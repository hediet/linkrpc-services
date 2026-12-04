"use strict";

if (process.platform !== "linux") {
	throw new Error(`node-peercred only supports Linux, received ${process.platform}`);
}
if (process.arch !== "x64" && process.arch !== "arm64") {
	throw new Error(`node-peercred does not support Linux architecture ${process.arch}`);
}

module.exports = require(`./node-peercred.linux-${process.arch}-gnu.node`);
