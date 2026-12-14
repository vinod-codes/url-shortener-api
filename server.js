'use strict';
/**
 * Entry point: starts the URL Shortener API on PORT (default 3000).
 * The database file `urls.db` is created next to this file on first run.
 */
const { createApp } = require('./app');

const PORT = Number(process.env.PORT || 3000);
const { app, db } = createApp();

const server = app.listen(PORT, () => {
  console.log(`URL Shortener API listening on http://localhost:${PORT}`);
});

// Close the database cleanly on Ctrl+C / process stop.
function shutdown() {
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
