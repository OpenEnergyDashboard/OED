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
		// SHL Can the errMsg include the location in some reasonable format so people know what caused the error?
		const errMsg = 'Cannot resolve a holiday without a location.';
		log.error(errMsg);
		throw new Error(errMsg);
	}

	return holidayProvider;
}

// Huss, could you confirm whether you meant earlier holidays were needed only
// for RRule context?
// SHL I'm not sure but the current code looks okay so I think this is resolved.

/**
 * Returns all calendar years that may contain a holiday inside the requested
 * date range.
 *
 * The end year is included here. Holidays that occur on or after the actual
 * end date are removed later by the half-open range check.
 *
 * @param {string} startDateKey Inclusive start date in YYYY-MM-DD format.
 * @param {string} endDateKey Exclusive end date in YYYY-MM-DD format.
 * @returns {Array<number>} The calendar years in the range.
 */
function getYearsInRange(startDateKey, endDateKey) {
	const startDate = moment.utc(startDateKey, 'YYYY-MM-DD', true);
	const endDate = moment.utc(endDateKey, 'YYYY-MM-DD', true);

	if (!startDate.isValid() || !endDate.isValid()) {
		const errMsg = `Invalid date range for holiday replacement years: ${startDateKey} to ${endDateKey}.`;
		log.error(errMsg);
		throw new Error(errMsg);
	}

	const startYear = startDate.year();
	const endYear = endDate.year();
	const years = [];

	for (let year = startYear; year <= endYear; year += 1) {
		years.push(year);
	}

	return years;
}

/**
 * Converts a Conversion Segment boundary into a YYYY-MM-DD date.
 *
 * This uses the same -infinity and infinity handling as the existing RRule
 * code. Patterned Conversion Segment boundaries are expected to be at
 * midnight.
 *
 * @param {*} value The Conversion Segment boundary.
 * @returns {string} The normalized date in YYYY-MM-DD format.
 */
function getDateKey(value) {
	const date = moment.utc(getRruleDate(value));

	if (!date.isValid()) {
		// SHL Two thoughts. First, I would hope that the date is never invalid since it comes from
		// other OED code. Given it is very unlikely, would some other code fail anyway to catch?
		// It is okay to leave this but just noting. Second, I like having the value but could the
		// date returned be included to provide more information?
		const errMsg = `Invalid date for holiday replacement lookup: ${value}`;
		log.error(errMsg);
		throw new Error(errMsg);
	}
	// SHL I like the change to using moment in this function. I have not carefully checked the complete
	// flow but it seems the dates was in moment, then returned as a string and used later as a date
	// so I'm wondering if the code should pass round moment objects to make it all cleaner.
	return date.format('YYYY-MM-DD');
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
	const startDateKey = getDateKey(startDate);
	const endDateKey = getDateKey(endDate);

	// Adam: The error propagates to the existing caller rather than being silently handled here.
	// SHL I'm unclear from my quick look when/how these types of errors are handled. Could you look
	// into how far they go back in the call stack and make sure it is all okay?
	// If I'm reading the code correctly, these are strings so exactly what is being compared is unclear
	// to me. See another comment about using moment and then a true date comparison could be used.
	if (startDateKey >= endDateKey) {
		const errMsg =
		// I think the weekId should be converted to the name for the log msg.
		`Holiday replacement range for Week Pattern ${weekId} must have ` +
		`a start before its end: ` +
			`${startDate} to ${endDate}.`;
		log.error(errMsg);
		throw new Error(errMsg);
	}

	// The Week Pattern stores the optional Holiday Instance Group ID.
	const week = await Week.getById(weekId, conn);

	// SHL I would think if a single return with if/else if could avoid them being in multiple places.
	// Adam: Done — missing and empty groups now share one empty-result return.
	// SHL I see the change in the logic but the returns are either not explicit or may be uncertain to me in parts.
	// Could you check this out?
	let members = [];

	if (week.holidayInstanceGroupId != null) {
		members = await HolidayGroupMember.getByGroupId(week.holidayInstanceGroupId, conn);
	}

	// SHL Does OED allow an empty members list if there is a holiday group? If so, that should probably be reconsidered.
	// Adam: An empty Holiday Rate Group is treated as having no holiday
	// replacements, so the normal weekly pattern continues unchanged.
	// SHL I think I understand what your code is doing. My concern is if when this happens it either
	// represents a failure of the code or OED should have stopped this earlier via the admin UI.
	// I'm adding that to my list to look at in the client code.
	if (members.length === 0) {
		return new Map();
	}

	// Each member provides the saved holiday name and location together with
	// the Day Pattern that replaces the normal weekly pattern.
	const years = getYearsInRange(startDateKey, endDateKey);

	// Reuse providers and their yearly results when multiple configured
	// holidays use the same location.
	const providersByLocation = new Map();
	const holidaysByLocationAndYear = new Map();

	// SHL Noting that if you convert to moments then maybe this requires it to
	// convert to s string for the map (but not sure).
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

		// Were you able to find out if the holiday server can do multiple years/holidays?
		for (const year of years) {
			const providerCacheKey = `${location}:${year}`;

			if (!holidaysByLocationAndYear.has(providerCacheKey)) {
				let providerHolidays;

				try {
					providerHolidays = provider.getHolidays(year, 'en');
				} catch (error) {
					const errMsg = `Unable to resolve holidays for ${location} in ${year}: ${error.message}`;
					log.error(errMsg, error);
					throw new Error(errMsg);
				}

				// Adam: Huss, would you prefer a full schema check instead?
				// SHL: If OED is going to start checking the values from the holiday server then it should
				// be done systematically and centrally (if possible). My quick check did not see complete
				// validation on the client side so this is a larger change. I've added it to future items list.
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

				// SHL Here you do start/end but see my comment above.
				// Adam: The range is intentionally half-open: the start is included and the
				// end is excluded. This prevents adjacent Conversion Segments from processing
				// the same holiday twice.
				// Use a half-open date range: include the start date and
				// exclude the end date so adjacent segments do not overlap.
				// SHL Okay, maybe have a clear comment about this.
				// SHL I'm again wondering about the use of what seems to be strings here rather than moment dates.
				if (holidayDate >= startDateKey && holidayDate < endDateKey) {
					if (replacements.has(holidayDate)) {
						// SHL If you want to be clear this msg could include the one used (if easy) and the name of the one not used.
						log.warn(
							`Multiple holiday replacements resolved for ` +
							`${holidayDate}; using the first replacement.`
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
