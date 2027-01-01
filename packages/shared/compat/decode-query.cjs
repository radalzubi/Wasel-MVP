// query-string 7 calls require('decode-uri-component') as a function. The
// patched decoder ships an ESM default. Keep the adapter local to that import.
module.exports = require('decode-uri-component').default;
