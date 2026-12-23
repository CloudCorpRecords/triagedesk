#!/usr/bin/env node
'use strict';

const { getUserDataDirs, removeAppDataDirs } = require('../app/reset-app-data');

function main() {
  const candidates = getUserDataDirs();
  const result = removeAppDataDirs(candidates);

  if (result.removed.length > 0) {
    for (const removedPath of result.removed) {
      console.log(`Removed: ${removedPath}`);
    }
  } else {
    console.log(`Nothing to remove — no saved app data found (checked: ${candidates.join(', ')}).`);
  }

  if (result.errors.length > 0) {
    for (const errMsg of result.errors) {
      console.error(`Error: ${errMsg}`);
    }
    process.exitCode = 1;
  }
}

main();
