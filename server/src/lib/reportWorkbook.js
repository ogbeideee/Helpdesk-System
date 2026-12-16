// Reports use ExcelJS's in-memory workbook. Loading its full entry point also
// loads the streaming ZIP writer, which expects the legacy Archiver API.
module.exports = require('exceljs/lib/doc/workbook');
