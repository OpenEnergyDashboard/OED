/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */

const { chai, mocha, expect } = require('../common');
const { app, testDB } = require('../commonTestDB');
const fs = require('fs');
const assert = require('assert');
const path = require('path');
const { execFileSync } = require('child_process');
const { HTTP_CODES } = require('../../util/httpCodes');
const User = require('../../models/User');
const { createUserWithRole, getTokenForRole, logoutWithToken } = require('../util/accessHelpers');

const sharedBody = { message: 'test' };
const sharedQuery = {
	logLimit: 10,
	timeInterval: 'LAST_24_HOURS',
	logTypes: 'info',
};
const raw = fs.readFileSync(path.resolve(__dirname, 'routes.json'), 'utf8');
const routeData = JSON.parse(raw);
const ROUTES_DIR = path.resolve(__dirname, '../../routes');


/*This test is built to test the integrity of the standing auth middleware on routes along with the what
routes can each user access. The routes.json file holds all of the routes along with the different types
of authentication they have */

mocha.describe('Testing User Routes', () => {
	mocha.describe('Check to make sure all routes have been included', () => {
		mocha.it('all routes in routes.json exist in the codebase', () => {

			// routes derived from routes.json 
			const expectedLocal = loadExpectedLocalPaths();
			// routes found in src/server/routes
			const actualLocal = findActualLocalPathsViaGrep();

			// set that holds routes in routes.json that are missing in the routes files
			const missing = [...expectedLocal].filter((p) => !actualLocal.has(p));
			// set that holds routes found in routes files that are not in route.json 
			const unexpected = [...actualLocal].filter((p) => !expectedLocal.has(p));

			if (missing.length || unexpected.length) {
				missing.sort();
				unexpected.sort();
				// assertion error message on the test failing
				assert.fail(
					[
						'',
						`${missing.length} route(s): (in routes.json but not found in src/server/routes):`,
						...missing.map((p) => `  - ${p}`),
						'',
						`${unexpected.length} route(s): (found in src/server/routes but not listed in routes.json):`,
						...unexpected.map((p) => `  - ${p}`),
						''
					].join('\n')
				);
			}
		});
	});

	// ADMIN USER TESTS
	mocha.describe('ADMIN USER', () => {
		let token;
		// log in admin user and get token before each test
		mocha.beforeEach('admin user logs in', async () => {
			token = await getTokenForRole(User.role.ADMIN, testDB.getConnection());
		});
		mocha.afterEach('admin user logs out', async () => {
			await logoutWithToken(token);
		});

		// testing all of the admin auth routes against the admin user
		mocha.describe('Admin Auth GET + POST Routes', () => {
			// GET routes
			routeData.admin.GET.forEach((route) => {
				mocha.it(`GET ${route} - should allow admin`, async () => {
					const url = resolveParams(route);
					const req = chai
						.request(app)
						.get(url)
						.set('token', token)
						.query(sharedQuery);
					const res = await req.send(sharedBody);
					// status code 400, 202, or 200 is considered a pass and a route was accessed
					expect(res.status).to.be.oneOf([HTTP_CODES.BAD_REQUEST, HTTP_CODES.ACCEPTED, HTTP_CODES.OK]);
				});
			});
			// POST routes
			routeData.admin.POST.forEach((route) => {
				mocha.it(`POST ${route} - should allow admin`, async () => {
					const url = resolveParams(route);
					const req = chai.request(app).post(url).set('token', token);
					const res = await req.send(sharedBody);
					// status code 400, 202, or 200 is considered a pass and a route was accessed
					expect(res.status).to.be.oneOf([HTTP_CODES.OK, HTTP_CODES.BAD_REQUEST, HTTP_CODES.ACCEPTED]);
				});
			});
		});

		// test all routes that have optional auth
		mocha.describe('Optional Auth GET Routes', () => {
			routeData.Optional.GET.forEach((route) => {
				mocha.it(`GET ${route} - should allow admin`, async () => {
					const url = resolveParams(route);
					const req = chai
						.request(app)
						.get(url)
						.set('token', token)
						.query(sharedQuery);
					const res = await req.send(sharedBody);
					expect(res.status).to.be.oneOf([HTTP_CODES.BAD_REQUEST, HTTP_CODES.ACCEPTED, HTTP_CODES.OK, HTTP_CODES.INTERNAL_SERVER_ERROR]);
				});
			});
		});
		// test the login route
		mocha.describe('User Auth POST Routes', () => {
			routeData.User.POST.forEach((route) => {
				mocha.it(`POST ${route} - should allow admin`, async () => {
					const url = resolveParams(route);
					const req = chai.request(app).post(url).set('token', token);
					const res = await req.send(sharedBody);
					// should always pass with either 200 or 202 (shows 400 most likely because user is logged in
					// before it is tested)
					expect(res.status).to.be.oneOf([HTTP_CODES.OK, HTTP_CODES.BAD_REQUEST, HTTP_CODES.ACCEPTED]);
				});
			});
		});
		// test the obvius route
		mocha.describe('Obvius Auth ALL Route', () => {
			// obvius route is listed as router.all but is a POST route
			routeData.Obvius.ALL.forEach((route) => {
				mocha.it(`ALL ${route} - should allow admin`, async () => {
					const url = resolveParams(route);
					const req = chai.request(app).post(url).set('token', token);
					const res = await req.send(sharedBody);
					expect(res.status).to.be.oneOf([HTTP_CODES.NOT_ACCEPTABLE, HTTP_CODES.BAD_REQUEST, HTTP_CODES.ACCEPTED]);
				});
			});
		});

		// this is for any routes that do not have any auth middleware
		mocha.describe('Unauthenticated User GET + POST Routes', () => {
			routeData.UnauthenticatedUser.GET.forEach((route) => {
				mocha.it(`GET ${route} - should allow admin`, async () => {
					const url = resolveParams(route);
					const req = chai.request(app).get(url).set('token', token);
					const res = await req.send(sharedBody);
					expect(res.status).to.be.oneOf([HTTP_CODES.OK, HTTP_CODES.BAD_REQUEST, HTTP_CODES.ACCEPTED]);
				});
			});
		});
	});
	// EXPORT USER TEST
	mocha.describe('EXPORT USER', () => {
		// create a new token variable for separate user
		let token;
		// log in as user
		mocha.beforeEach('export user logs in', async () => {
			token = await getTokenForRole(User.role.EXPORT, testDB.getConnection());
		});
		mocha.afterEach('export user logs out', async () => {
			await logoutWithToken(token);
		});

		// test an export user against admin routes
		mocha.describe('Admin Auth GET + POST Routes', () => {
			routeData.admin.GET.forEach((route) => {
				mocha.it(`GET ${route} - should not allow export`, async () => {
					const url = resolveParams(route);
					const req = chai
						.request(app)
						.get(url)
						.set('token', token)
						.query(sharedQuery);
					const res = await req.send(sharedBody);
					// status code of all these routes should be either a 401 or 403
					expect(res.status).to.be.oneOf([HTTP_CODES.UNAUTHORIZED, HTTP_CODES.FORBIDDEN]);
				});
			});

			routeData.admin.POST.forEach((route) => {
				mocha.it(`POST ${route} - should not allow export`, async () => {
					const url = resolveParams(route);
					const req = chai.request(app).post(url).set('token', token);
					const res = await req.send(sharedBody);
					// status code of all these routes should be either a 401 or 403
					expect(res.status).to.be.oneOf([HTTP_CODES.FORBIDDEN, HTTP_CODES.UNAUTHORIZED]);
				});
			});
		});
		// test export user against the optional auth routes
		mocha.describe('Optional Auth Routes', () => {
			routeData.Optional.GET.forEach((route) => {
				mocha.it(`GET ${route} - should allow export`, async () => {
					const url = resolveParams(route);
					const req = chai
						.request(app)
						.get(url)
						.set('token', token)
						.query(sharedQuery);
					const res = await req.send(sharedBody);
					// status code 400, 202, 200, and 500 signifies access
					expect(res.status).to.be.oneOf([HTTP_CODES.BAD_REQUEST, HTTP_CODES.ACCEPTED, HTTP_CODES.OK, HTTP_CODES.INTERNAL_SERVER_ERROR]);
				});
			});
		});
		// test export user against user route (just login - this should pass for every user that is given a role)
		mocha.describe('User Auth POST Routes', () => {
			routeData.User.POST.forEach((route) => {
				mocha.it(`POST ${route} - should allow export`, async () => {
					const url = resolveParams(route);
					const req = chai.request(app).post(url).set('token', token);
					const res = await req.send(sharedBody);
					// should always pass with either 200 or 202 (shows 400 most likely because user is logged in
					// before it is tested)
					expect(res.status).to.be.oneOf([HTTP_CODES.BAD_REQUEST, HTTP_CODES.OK, HTTP_CODES.ACCEPTED]);
				});
			});
		});

		// test obvius user route
		mocha.describe('Obvius Auth ALL Route', () => {
			routeData.Obvius.ALL.forEach((route) => {
				mocha.it(`ALL ${route} - should allow export`, async () => {
					const url = resolveParams(route);
					const req = chai.request(app).post(url).set('token', token);
					const res = await req.send(sharedBody);
					// should always pass with a 406
					expect(res.status).to.be.oneOf([HTTP_CODES.NOT_ACCEPTABLE]);
				});
			});
		});

		// testing unauthenticated user routes
		mocha.describe('Unauthenticated User GET Routes', () => {
			routeData.UnauthenticatedUser.GET.forEach((route) => {
				mocha.it(`GET ${route} - should allow export`, async () => {
					const url = resolveParams(route);
					const req = chai.request(app).get(url).set('token', token);
					const res = await req.send(sharedBody);
					// should all pass with a 200, 400, or 202
					expect(res.status).to.be.oneOf([HTTP_CODES.OK, HTTP_CODES.BAD_REQUEST, HTTP_CODES.ACCEPTED]);
				});
			});
		});
	});

	//OBVIUS USER TESTS
	mocha.describe('OBVIUS USER', () => {
		let token;
		// log in as obvius user before each route
		mocha.beforeEach('obvius user logs in', async () => {
			token = await getTokenForRole(User.role.OBVIUS, testDB.getConnection());
		});
		mocha.afterEach('obvius user logs out', async () => {
			await logoutWithToken(token);
		});


		// obvius user against admin auth routes
		mocha.describe('Admin Auth GET + POST Routes', () => {
			routeData.admin.GET.forEach((route) => {
				mocha.it(`GET ${route} - should not allow obvius`, async () => {
					const url = resolveParams(route);
					const req = chai
						.request(app)
						.get(url)
						.set('token', token)
						.query(sharedQuery);
					const res = await req.send(sharedBody);
					// user should be forbidden access with either a 401 or 403
					expect(res.status).to.be.oneOf([HTTP_CODES.UNAUTHORIZED, HTTP_CODES.FORBIDDEN]);
				});
			});

			routeData.admin.POST.forEach((route) => {
				mocha.it(`POST ${route} - should not allow obvius`, async () => {
					const url = resolveParams(route);
					const req = chai.request(app).post(url).set('token', token);
					const res = await req.send(sharedBody);
					expect(res.status).to.be.oneOf([HTTP_CODES.FORBIDDEN, HTTP_CODES.UNAUTHORIZED]);
				});
			});
		});
		// test for optional auth routes
		mocha.describe('Optional Auth GET Routes', () => {
			routeData.Optional.GET.forEach((route) => {
				mocha.it(`GET ${route} - should allow obvius`, async () => {
					const url = resolveParams(route);
					const req = chai
						.request(app)
						.get(url)
						.set('token', token)
						.query(sharedQuery);
					const res = await req.send(sharedBody);
					// should pass with either a 400, 500, 202, or 200
					expect(res.status).to.be.oneOf([HTTP_CODES.BAD_REQUEST, HTTP_CODES.ACCEPTED, HTTP_CODES.OK, HTTP_CODES.INTERNAL_SERVER_ERROR]);
				});
			});
		});
		// login user route
		mocha.describe('User Auth POST Routes', () => {
			routeData.User.POST.forEach((route) => {
				mocha.it(`POST ${route} - should allow obvius`, async () => {
					const url = resolveParams(route);
					const req = chai.request(app).post(url).set('token', token);
					const res = await req.send(sharedBody);
					// should pass with a 200, might return 400 because user is already logged in before testing route
					expect(res.status).to.be.oneOf([HTTP_CODES.OK, HTTP_CODES.BAD_REQUEST, HTTP_CODES.ACCEPTED]);
				});
			});
		});

		// obvius route for obvius user
		mocha.describe('Obvius Auth ALL Route', () => {
			routeData.Obvius.ALL.forEach((route) => {
				mocha.it(`ALL ${route} - should allow obvius`, async () => {
					const url = resolveParams(route);
					const req = chai.request(app).post(url).set('token', token);
					const res = await req.send(sharedBody);
					// should pass with a 406, 400, or 200
					expect(res.status).to.be.oneOf([HTTP_CODES.NOT_ACCEPTABLE, HTTP_CODES.BAD_REQUEST, HTTP_CODES.ACCEPTED]);
				});
			});
		});

		// unauthenticated routes for obvius user
		mocha.describe('Unauthenticated User GET Routes', () => {
			routeData.UnauthenticatedUser.GET.forEach((route) => {
				mocha.it(`GET ${route} - should allow obvius`, async () => {
					const url = resolveParams(route);
					const req = chai.request(app).get(url).set('token', token);
					const res = await req.send(sharedBody);
					// should pass with a 200, 400, or 202
					expect(res.status).to.be.oneOf([HTTP_CODES.OK, HTTP_CODES.BAD_REQUEST, HTTP_CODES.ACCEPTED]);
				});
			});
		});
	});
	// CSV USER TESTS
	mocha.describe('CSV USER', () => {
		// new token variables for a separate user
		let token;
		// login with a new user for each route
		mocha.beforeEach('csv user logs in', async () => {
			token = await getTokenForRole(User.role.CSV, testDB.getConnection());
		});
		mocha.afterEach('csv user logs out', async () => {
			await logoutWithToken(token);
		});

		// csv user trying admin routes - should all forbid access with a 401 or 403
		mocha.describe('Admin Auth GET + POST Routes', () => {
			routeData.admin.GET.forEach((route) => {
				mocha.it(`GET ${route} - should not allow csv`, async () => {
					const url = resolveParams(route);
					const req = chai
						.request(app)
						.get(url)
						.set('token', token)
						.query(sharedQuery);
					const res = await req.send(sharedBody);
					expect(res.status).to.be.oneOf([HTTP_CODES.UNAUTHORIZED, HTTP_CODES.FORBIDDEN]);
				});
			});

			routeData.admin.POST.forEach((route) => {
				mocha.it(`POST ${route} - should not allow csv`, async () => {
					const url = resolveParams(route);
					const req = chai.request(app).post(url).set('token', token);
					const res = await req.send(sharedBody);
					expect(res.status).to.be.oneOf([HTTP_CODES.FORBIDDEN, HTTP_CODES.UNAUTHORIZED]);
				});
			});
		});

		// csv user for optional auth routes
		mocha.describe('Optional Auth GET Routes', () => {
			routeData.Optional.GET.forEach((route) => {
				mocha.it(`GET ${route} - should allow csv`, async () => {
					const url = resolveParams(route);
					const req = chai
						.request(app)
						.get(url)
						.set('token', token)
						.query(sharedQuery);
					const res = await req.send(sharedBody);
					expect(res.status).to.be.oneOf([HTTP_CODES.BAD_REQUEST, HTTP_CODES.ACCEPTED, HTTP_CODES.OK, HTTP_CODES.INTERNAL_SERVER_ERROR]);
				});
			});
		});
		// user should login - will return a 400 because user is already logged in
		mocha.describe('User Auth POST Routes', () => {
			routeData.User.POST.forEach((route) => {
				mocha.it(`POST ${route} - should allow csv`, async () => {
					const url = resolveParams(route);
					const req = chai.request(app).post(url).set('token', token);
					const res = await req.send(sharedBody);
					expect(res.status).to.be.oneOf([HTTP_CODES.OK, HTTP_CODES.BAD_REQUEST, HTTP_CODES.ACCEPTED]);
				});
			});
		});
		// csv user logged in with a 406
		mocha.describe('Obvius Auth ALL Route', () => {
			routeData.Obvius.ALL.forEach((route) => {
				mocha.it(`ALL ${route} - should allow csv`, async () => {
					const url = resolveParams(route);
					const req = chai.request(app).post(url).set('token', token);
					const res = await req.send(sharedBody);
					expect(res.status).to.be.oneOf([HTTP_CODES.NOT_ACCEPTABLE, HTTP_CODES.BAD_REQUEST, HTTP_CODES.ACCEPTED]);
				});
			});
		});
		// csv user tries unauthenticated route
		mocha.describe('Unauthenticated User GET Routes', () => {
			routeData.UnauthenticatedUser.GET.forEach((route) => {
				mocha.it(`GET ${route} - should allow csv`, async () => {
					const url = resolveParams(route);
					const req = chai.request(app).get(url).set('token', token);
					const res = await req.send(sharedBody);
					expect(res.status).to.be.oneOf([HTTP_CODES.OK, HTTP_CODES.BAD_REQUEST, HTTP_CODES.ACCEPTED]);
				});
			});
		});
	});
});

/*This class was made to to hold the user instances as objects - this was to create separation of credentials from the code so it
is easier to create, edit, and change*/
class TestUsers {

	static async admin() {
		return await createUserWithRole(User.role.ADMIN, testDB.getConnection());
	}

	static async csv() {
		return await createUserWithRole(User.role.CSV, testDB.getConnection()
		);
	}

	static async export() {
		return await createUserWithRole(User.role.EXPORT, testDB.getConnection());
	}

	static async obvius() {
		return await createUserWithRole(User.role.OBVIUS, testDB.getConnection());
	}
}

/**
* This function is used to resolve the parameters in the routes.json file to a number so that they can be tested
* @param route - the route from routes.json that is being tested
* @returns {string} - the route with the parameters replaced by numbers
*/
function resolveParams(route) {
	return route.replace(/:([A-Za-z_]+)/g, '1');
}

/**
 * Finds the routes.json file by checking multiple possible locations.
 * @returns {string} - the path to the routes.json file
 * @throws {Error} - if the file is not found
 */
function findRoutesJson() {
	const candidates = [
		path.resolve(__dirname, 'routes.json'),
		path.resolve(__dirname, '..', 'routes.json'),
		path.resolve(__dirname, '..', '..', 'routes.json'),
		path.resolve(__dirname, '..', '..', '..', 'routes.json'),
		path.resolve(process.cwd(), 'routes.json'),
	];

	for (const p of candidates) {
		if (fs.existsSync(p)) return p;
	}

	throw new Error(
		'routes.json not found. Tried:\n' +
		candidates.map((c) => `  - ${c}`).join('\n'),
	);
}

const ROUTES_JSON = findRoutesJson();

/**
 * Normalizes a path string by trimming whitespace, ensuring it starts with a slash, and removing trailing slashes.
 * @param {*} p the path string to normalize
 * @returns {string|null} - the normalized path string, or null if the input is not a valid string
 */
function normalizePath(p) {
	if (typeof p !== 'string') return null;
	let s = p.trim();
	if (!s) return null;
	if (!s.startsWith('/')) s = '/' + s;
	if (s.length > 1) s = s.replace(/\/+$/, '');
	return s;
}

/**
 * Escapes a string for use in an egrep pattern, so that it is treated as a literal string rather than a regular expression.
 * @param {string} str - the string to escape
 * @returns {string} - the escaped string
 */
function escapeForEgrepLiteral(str) {
	return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Converts an API path to a local router path.
 * @param {*} apiPath the API path to convert
 * @returns {string|null} - the local router path, or null if the input is not a valid string
 */
function apiToRouterLocal(apiPath) {
	const s = normalizePath(apiPath);
	if (!s) return null;

	const parts = s.split('/').filter(Boolean);
	if (parts.length >= 2 && parts[0] === 'api') {
		const rest = parts.slice(2);
		return '/' + rest.join('/');
	}

	// if it doesn't start with /api, treat as already local
	return s;
}

/**
 * Loads the expected local paths from routes.json and returns them as a Set of strings.
 * @returns {Set<string>} - the set of expected local paths
 */
function loadExpectedLocalPaths() {
	if (!fs.existsSync(ROUTES_JSON)) {
		throw new Error(`routes.json not found at: ${ROUTES_JSON}`);
	}
	const raw = fs.readFileSync(ROUTES_JSON, 'utf8');
	const doc = JSON.parse(raw);
	const expected = new Set();
	for (const group of Object.values(doc)) {
		if (!group || typeof group !== 'object') { continue; }

		for (const routes of Object.values(group)) {
			if (!Array.isArray(routes)) { continue; }

			for (const r of routes) {
				const local = apiToRouterLocal(r);
				if (local !== null) { expected.add(local); }
			}
		}
	}
	return expected;
}

/**
 * Finds all local paths in the src/server/routes directory by using grep to search for route definitions.
 * @returns {Set<string>} - the set of actual local paths
 */
function findActualLocalPathsViaGrep() {
	if (!fs.existsSync(ROUTES_DIR)) {
		throw new Error(`routes directory not found at: ${ROUTES_DIR}`);
	}

	const IDENT = '[A-Za-z_$][A-Za-z0-9_$]*';
	const WS = '[[:space:]]*';
	const METHODS = '(get|post|put|patch|delete|all)';

	// capture the route after .get('...')
	const patternCall =
		`${IDENT}${WS}\\.${WS}${METHODS}${WS}\\(${WS}'([^']+)'`;

	// capture the route after .route('...')
	const patternRoute =
		`${IDENT}${WS}\\.${WS}route${WS}\\(${WS}'([^']+)'${WS}\\)`;

	// run grep twice and extract captured group 1 from each line of output, which is the route string
	const baseArgs = [
		'-R',
		'--line-number',
		'--extended-regexp',
		'--exclude-dir=node_modules',
		'--exclude-dir=dist',
		'--exclude-dir=build'
	];

	/**
	 * Runs grep with the given pattern and returns the output as a string.
	 * @param {*} pattern the grep pattern to search for
	 * @returns {string} - the output of grep
	 * @throws {Error} - if grep fails with an error other than exit code 1 (no matches)
	 */
	function run(pattern) {
		try {
			return execFileSync('grep', [...baseArgs, pattern, ROUTES_DIR], { encoding: 'utf8' });
		} catch (e) {
			// exit code 1 = no matches (not an error for us)
			if (e && typeof e.status === 'number' && e.status === 1) return '';
			throw e;
		}
	}

	const out = run(patternCall) + '\n' + run(patternRoute);
	const found = new Set();
	for (const line of out.split('\n')) {
		if (!line) continue;
		const m = line.match(/'([^']+)'/);
		if (!m) continue;
		const p = normalizePath(m[1]);
		if (p) found.add(p);
	}

	return found;
}