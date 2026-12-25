// api/index.js
// Vercel Serverless Function entry point wrapping the compiled Express application.
const { createApp } = require("../dist/server.js");

module.exports = createApp();
