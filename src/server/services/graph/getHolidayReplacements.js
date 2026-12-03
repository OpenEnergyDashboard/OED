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
 * Returns every calendar year that overlaps the requested range, including
 * years that contain only part of the range.
 *
 * The range includes startDate and excludes endDate. The exclusive end avoids
 * processing the same boundary date in adjacent Conversion Segments.
 *
 * @param {Moment} startDate Inclusive range start.
 * @param {Moment} endDate Exclusive range end.
 * @returns {Array<number>} Calendar years overlapping the range.
 */
function getYearsInRange(startDate, endDate) {
	const startYear = startDate.year();
	const endYear = endDate.clone().subtract(1, 'day').year();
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
 * @param {string|Date} value The Conversion Segment boundary.
 * @returns {Moment} The normalized UTC date.
 * @see getRruleDate in ./generateRrule.js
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

	if (
		date.hour() !== 0 ||
		date.minute() !== 0 ||
		date.second() !== 0 ||
		date.millisecond() !== 0
	) {
		const errMsg =
			`Conversion Segment boundary must be at midnight for holiday ` +
			`replacement lookup. Input: ${value}; converted date: ${rruleDate}.`;
		log.error(errMsg);
		throw new Error(errMsg);
	}

	return date.startOf('day');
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
 * @param {number} weekId The Week Pattern ID.
 * @param {string|Date} startDate Inclusive Conversion Segment start date.
 * @param {string|Date} endDate Exclusive Conversion Segment end date.
 * @param {Object} conn The database connection to use.
 * @returns {Promise<Map<string, Object>>} Replacements inserted in chronological date order.
 */
async function getHolidayReplacements(weekId, startDate, endDate, conn) {
	const startDateMoment = getDate(startDate);
	const endDateMoment = getDate(endDate);
	const week = await Week.getById(weekId, conn);

	if (!startDateMoment.isBefore(endDateMoment)) {
		const errMsg =
			`Holiday replacement range for Week Pattern "${week.name}" ` +
			`must have a start before its end: ` +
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

		// Loop over each year because date-holidays returns holidays per year.
		for (const year of years) {
			const providerCacheKey = `${location}:${year}`;
			if (!holidaysByLocationAndYear.has(providerCacheKey)) {
				// This holiday and year are not yet processed.
				let providerHolidays;

				try {
					// date-holidays returns all holidays for this provider location and year.
					// Configured Holiday Rates are selected from this cached result below.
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
				const holidayDateMoment = moment.utc(
					String(match.date),
					['YYYY-MM-DD HH:mm:ss', 'YYYY-MM-DD'],
					true
				).startOf('day');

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
						log.warn(
							`Multiple holiday replacements resolved for ${holidayDate}; ` +
							`using "${existingReplacement.holidayName}" and ignoring ` +
							`"${holidayName}".`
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

	// Insert the replacement entries into the returned Map in chronological order.
	// Map iteration preserves insertion order.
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
