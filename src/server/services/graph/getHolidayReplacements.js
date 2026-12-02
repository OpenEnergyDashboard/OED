/* This Source Code Form is subject to the terms of the Mozilla Public
* License, v. 2.0. If a copy of the MPL was not distributed with this
* file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const DateHolidays = require('date-holidays');
const moment = require('moment');
const Week = require('../../models/Week');
const HolidayGroupMember = require('../../models/HolidayGroupMember');
const { getRruleDate } = require('./generateRrule');
const { log } = require('../../log');

const Holidays = DateHolidays.default || DateHolidays;

/**
 * Creates a date-holidays provider from an OED location.
 * OED stores holiday locations in one of these forms:
 * US
 * US-CA
 * US-CA-LA
 * @param {string} location The holiday location stored by OED.
 * @returns {Holidays} A configured date-holidays provider.
 */
function createHolidayProvider(location) {
	const locationParts = String(location).split('-');
	const country = locationParts[0];
	const state = locationParts[1];
	const region = locationParts[2];

	let holidayProvider;

	if (region) {
		holidayProvider = new Holidays(country, state, region);
	} else if (state) {
		holidayProvider = new Holidays(country, state);
	} else if (country) {
		holidayProvider = new Holidays(country);
	} else {
		const errMsg = `Cannot resolve a holiday without a location: ${JSON.stringify(location)}.`;
		log.error(errMsg);
		throw new Error(errMsg);
	}

	return holidayProvider;
}

/**
 * Returns all calendar years that may contain a holiday inside the requested
 * date range.
 *
 * @param {moment.Moment} startDate Inclusive range start.
 * @param {moment.Moment} endDate Exclusive range end.
 * @returns {Array<number>} The calendar years in the range.
 */
function getYearsInRange(startDate, endDate) {
	const startYear = startDate.year();
	const endYear = endDate.year();
	const years = [];

	for (let year = startYear; year <= endYear; year += 1) {
		years.push(year);
	}

	return years;
}

/**
 * Converts a Conversion Segment boundary into a UTC Moment date.
 *
 * This uses the same -infinity and infinity handling as the existing RRule
 * code. Patterned Conversion Segment boundaries are expected to be at
 * midnight.
 *
 * @param {*} value The Conversion Segment boundary.
 * @returns {moment.Moment} The normalized UTC date.
 */
function getDate(value) {
	const rruleDate = getRruleDate(value);
	const date = moment.utc(rruleDate);

	if (!date.isValid()) {
		const errMsg =
			`Invalid date for holiday replacement lookup. ` +
			`Input: ${value}; converted date: ${rruleDate}.`;
		log.error(errMsg);
		throw new Error(errMsg);
	}
	return date;
}

/**
 * Gets the holiday replacements for a Week Pattern inside a Conversion
 * Segment date range.
 *
 * The returned Map is keyed by the holiday's YYYY-MM-DD calendar date. Its
 * value identifies the Day Pattern that should eventually replace the normal
 * weekly pattern on that date.
 *
 * This function only resolves holiday dates. It does not change RRule
 * occurrences or create concrete Conversion Segments.
 *
 * @param {*} weekId The Week Pattern ID.
 * @param {*} startDate Inclusive Conversion Segment start date.
 * @param {*} endDate Exclusive Conversion Segment end date.
 * @param {*} conn The database connection to use.
 * @returns {Promise<Map<string, Object>>} Holiday replacements sorted by date.
 */
async function getHolidayReplacements(weekId, startDate, endDate, conn) {
	const startDateMoment = getDate(startDate);
	const endDateMoment = getDate(endDate);
	const week = await Week.getById(weekId, conn);

	if (!startDateMoment.isBefore(endDateMoment)) {
		// SHL OED logs do not usually include the id so that should be removed.
		const errMsg =
			`Holiday replacement range for Week Pattern "${week.name}" ` +
			`(ID ${weekId}) must have a start before its end: ` +
			`${startDate} to ${endDate}.`;
		log.error(errMsg);
		throw new Error(errMsg);
	}

	if (week.holidayInstanceGroupId == null) {
		// There are no holidays.
		return new Map();
	}

	const members = await HolidayGroupMember.getByGroupId(week.holidayInstanceGroupId, conn);

	if (members.length === 0) {
		// There are not holidays in the group. This really should not happen if the UI is working correctly.
		return new Map();
	}

	// Each member provides the saved holiday name and location together with
	// the Day Pattern that replaces the normal weekly pattern.
	const years = getYearsInRange(startDateMoment, endDateMoment);

	// Reuse providers and their yearly results when multiple configured
	// holidays use the same location.
	const providersByLocation = new Map();
	const holidaysByLocationAndYear = new Map();

	// Keyed by YYYY-MM-DD so that next step can efficiently check whether an
	// RRule occurrence is a configured holiday.
	const replacements = new Map();

	for (const member of members) {
		const location = member.location;
		const holidayName = member.holiday_name;

		if (!location) {
			const errMsg = `Cannot resolve holiday "${holidayName}" because it has no location.`;
			log.error(errMsg);
			throw new Error(errMsg);
		}
		if (!providersByLocation.has(location)) {
			providersByLocation.set(location, createHolidayProvider(location));
		}

		const provider = providersByLocation.get(location);

		// Loop over each year because holiday server returns on a per year basis.
		for (const year of years) {
			const providerCacheKey = `${location}:${year}`;
			if (!holidaysByLocationAndYear.has(providerCacheKey)) {
				// This holiday and year are not yet processed.
				let providerHolidays;

				try {
					providerHolidays = provider.getHolidays(year, 'en');
				} catch (error) {
					const errMsg = `Unable to resolve holidays for ${location} in ${year}: ${error.message}`;
					log.error(errMsg, error);
					throw new Error(errMsg);
				}
				holidaysByLocationAndYear.set(providerCacheKey, providerHolidays);
			}

			const providerHolidays = holidaysByLocationAndYear.get(providerCacheKey);

			// Match the configured holiday name exactly. Substring matching
			// could also select related holidays, such as "Day after
			// Thanksgiving Day" for "Thanksgiving Day".
			const match = providerHolidays.find(holiday => holiday.name === holidayName);

			if (match !== undefined) {
				// OED holiday exceptions apply to full calendar days, so
				// provider times (for example Halloween at 18:00) are ignored.
				// SHL I would need to check out the format of the match.date to see if it is possible to avoid this slice.
				// What I'm thinking about is if the full date could be directly used in moment and the format would remove
				// the time in the day. Do you know>
				// Adam: date-holidays returns YYYY-MM-DD HH:mm:ss. OED intentionally
				// extracts only YYYY-MM-DD because holiday exceptions replace whole calendar
				// days. This matches the existing import logic in routes/holidays.js.
				// SHL I understand what match.date returns. I do not see any slice in routes/holidays.js.
				// As in other places, I think it may be possible to use moment formatting or other moment
				// functions to get the desired value rather than the slice.
				const holidayDateMoment = moment.utc(
					String(match.date).slice(0, 10),
					'YYYY-MM-DD',
					true
				);

				if (!holidayDateMoment.isValid()) {
					const errMsg = `Holiday provider returned an invalid date for "${holidayName}": ${match.date}`;
					log.error(errMsg);
					throw new Error(errMsg);
				}

				const holidayDate = holidayDateMoment.format('YYYY-MM-DD');

				// Uses a half-open range with Moment comparison where the start day is included and the end day is excluded.
				if (
					holidayDateMoment.isSameOrAfter(startDateMoment, 'day') &&
					holidayDateMoment.isBefore(endDateMoment, 'day')
				) {
					if (replacements.has(holidayDate)) {
						const existingReplacement = replacements.get(holidayDate);
						// SHL As above, do not include id in log.
						log.warn(
							`Multiple holiday replacements resolved for ${holidayDate}; ` +
							`using "${existingReplacement.holidayName}" ` +
							`(instance ${existingReplacement.holidayInstanceId}) and ignoring ` +
							`"${holidayName}" (instance ${member.holiday_instance_id}).`
						);
					} else {
						replacements.set(holidayDate, {
							dayPatternId: member.day_pattern_id,
							holidayName,
							holidayInstanceId: member.holiday_instance_id,
							location
						});
					}
				}
			}
		}
	}

	// The loops above process members first, so explicitly sort the final Map
	// by calendar date before returning it.
	return new Map(
		Array.from(replacements.entries()).sort(
			([firstDate], [secondDate]) =>
				firstDate.localeCompare(secondDate)
		)
	);
}

module.exports = {
	getHolidayReplacements
};
