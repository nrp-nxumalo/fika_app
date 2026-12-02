# Fika Timetables

Fika Timetables is a user-friendly bus timetable viewer for Cape Town commuters. It brings Golden Arrow and MyCiTi route information into one searchable place so people can find the timetable they need without digging through static PDFs or operator pages.

The site is designed for quick everyday lookups: choose an operator, search by route name or number, select a direction, and view service days and stop times in a readable timetable layout. Route pages also make it easier to browse by operator or area, helping commuters discover services that pass through the places they travel from or to.

Fika is especially useful on phones, where timetable information needs to be fast, clear, and easy to scan while travelling. Recently viewed or saved timetables can be stored in the browser for offline access, giving users a practical backup when connectivity is limited.

The goal is simple: make public transport timetable information easier to find, easier to read, and easier to use for real trips.

## Development and deployment

Use Node.js 22.12+ on the 22.x line, or Node.js 24+. From the repository root:

```sh
npm install
npm install --prefix client
npm run dev
# In another terminal, start the frontend at http://localhost:3000:
npm start --prefix client
```

The frontend uses Vite. `REACT_APP_API_BASE_URL` still overrides the API URL
(default: local API on port 4000 in development, same origin in production).
`REACT_APP_GA4_MEASUREMENT_ID` still supports local analytics configuration.
Set these in `client/.env.local` or the build environment; they are public client
values. Production can continue to use the server's runtime `GA4_MEASUREMENT_ID`.

Run `npm run build` from the repository root to install build dependencies and
produce `client/build`, then `npm start` to serve the production app with Express.
The build keeps `/static/` asset URLs and generates `asset-manifest.json` for the
offline service worker. The HTML entry template now lives at `client/index.html`.

Run `npm test` for backend tests and `npm test --prefix client -- --runInBand`
for frontend tests. `npm run test:watch --prefix client` starts Jest watch mode.
Jest and Babel are configured directly; Create React App's `eject` command is no
longer applicable. Audit both dependency trees with `npm audit` and
`npm audit --prefix client`.

The `glob` and `minimatch` overrides pin patched releases because Jest's
transitive ranges still select vulnerable versions. Keep both normal tests and
`npm test --prefix client -- --runInBand --coverage` passing when updating them.
Remove the overrides once the upstream ranges select patched versions.
