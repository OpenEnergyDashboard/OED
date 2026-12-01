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
		// Adam: The error now includes the location value that caused the failure.
		const errMsg = `Cannot resolve a holiday without a location: ${JSON.stringify(location)}.`;
		log.error(errMsg);
		throw new Error(errMsg);
	}

	return holidayProvider;
}

// Huss, could you confirm whether you meant earlier holidays were needed only
// for RRule context?
// SHL I'm not sure but the current code looks okay so I think this is resolved.
// Adam: No additional lookup before the Conversion Segment start is needed.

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
		// SHL Two thoughts. First, I would hope that the date is never invalid since it comes from
		// other OED code. Given it is very unlikely, would some other code fail anyway to catch?
		// It is okay to leave this but just noting. Second, I like having the value but could the
		// date returned be included to provide more information?
		// Adam: The defensive validation remains, and the error now includes both
		// the original boundary and the value returned by getRruleDate().
		const errMsg =
			`Invalid date for holiday replacement lookup. ` +
			`Input: ${value}; converted date: ${rruleDate}.`;
		log.error(errMsg);
		throw new Error(errMsg);
	}
	// SHL I like the change to using moment in this function. I have not carefully checked the complete
	// flow but it seems the dates was in moment, then returned as a string and used later as a date
	// so I'm wondering if the code should pass round moment objects to make it all cleaner.
	// Adam: getDate() now returns a Moment. Moment objects are used internally
	// for year extraction and date comparisons.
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

	// SHL I'm unclear from my quick look when/how these types of errors are handled. Could you look
	// into how far they go back in the call stack and make sure it is all okay?
	// If I'm reading the code correctly, these are strings so exactly what is being compared is unclear
	// to me. See another comment about using moment and then a true date comparison could be used.
	// Adam: I traced this through getHolidayReplacements(),
	// timeVaryingPathConversion(), createCikVaryArray() and redoCikVary().
	// redoCikVary() catches and logs the error but does not rethrow it to the
	// route. Changing that application-wide behavior is outside this resolver.
	if (!startDateMoment.isBefore(endDateMoment)) {
		// I think the weekId should be converted to the name for the log msg.
		// Adam: The message now includes both the Week Pattern name and ID.
		const errMsg =
			`Holiday replacement range for Week Pattern "${week.name}" ` +
			`(ID ${weekId}) must have a start before its end: ` +
			`${startDate} to ${endDate}.`;
		log.error(errMsg);
		throw new Error(errMsg);
	}

	// SHL I would think if a single return with if/else if could avoid them being in multiple places.
	// SHL I see the change in the logic but the returns are either not explicit or may be uncertain to me in parts.
	// Could you check this out?
	// Adam: The missing-group and empty-group cases now use two explicit early
	// returns so each outcome is unambiguous.
	if (week.holidayInstanceGroupId == null) {
		return new Map();
	}

	const members = await HolidayGroupMember.getByGroupId(week.holidayInstanceGroupId, conn);

	// SHL Does OED allow an empty members list if there is a holiday group? If so, that should probably be reconsidered.
	// SHL I think I understand what your code is doing. My concern is if when this happens it either
	// represents a failure of the code or OED should have stopped this earlier via the admin UI.
	// I'm adding that to my list to look at in the client code.
	// Adam: This remains a defensive fallback. If an empty group reaches this
	// resolver, the normal weekly pattern continues; preventing that configuration
	// belongs to the client-side validation Huss is reviewing.
	if (members.length === 0) {
		return new Map();
	}

	// Each member provides the saved holiday name and location together with
	// the Day Pattern that replaces the normal weekly pattern.
	const years = getYearsInRange(startDateMoment, endDateMoment);

	// Reuse providers and their yearly results when multiple configured
	// holidays use the same location.
	const providersByLocation = new Map();
	const holidaysByLocationAndYear = new Map();

	// SHL Noting that if you convert to moments then maybe this requires it to
	// convert to s string for the map (but not sure).
	// Adam: Moment objects are used for validation and comparisons. The final Map
	// still uses YYYY-MM-DD strings because object keys compare by identity, while
	// equal date strings provide stable lookup keys.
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
		// Adam: date-holidays returns all holidays for one location and year. This
		// loop requests every relevant year, while the location/year cache avoids
		// repeated provider calls for holidays sharing a location.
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

				// SHL: If OED is going to start checking the values from the holiday server then it should
				// be done systematically and centrally (if possible). My quick check did not see complete
				// validation on the client side so this is a larger change. I've added it to future items list.
				// Adam: No additional schema validation was added because centralized
				// provider validation is a larger future item, as discussed.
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
				// SHL Okay, maybe have a clear comment about this.
				// SHL I'm again wondering about the use of what seems to be strings here rather than moment dates.
				// Adam: The condition now directly expresses the half-open range with Moment
				// comparisons: the start day is included and the end day is excluded.
				if (
					holidayDateMoment.isSameOrAfter(startDateMoment, 'day') &&
					holidayDateMoment.isBefore(endDateMoment, 'day')
				) {
					if (replacements.has(holidayDate)) {
						// SHL If you want to be clear this msg could include the one used (if easy) and the name of the one not used.
						// Adam: The warning now identifies the holiday instance kept and the
						// holiday instance ignored.
						const existingReplacement = replacements.get(holidayDate);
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
