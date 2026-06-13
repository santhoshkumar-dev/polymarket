/**
 * Helpers for turning ioredis XRANGE/XREVRANGE results into plain objects.
 * An entry comes back as [id, [field, value, field, value, ...]].
 */
'use strict';

function fieldsToObj(fields) {
  const o = {};
  for (let i = 0; i < fields.length; i += 2) o[fields[i]] = fields[i + 1];
  return o;
}

/** [[id, [..fields..]], ...] -> [{ id, ...fields }, ...] (ascending by id) */
function parseEntries(entries) {
  return (entries || []).map(([id, fields]) => ({ id, ...fieldsToObj(fields) }));
}

module.exports = { fieldsToObj, parseEntries };
