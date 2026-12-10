// Loads plain functions/constants from server.js source so they can be unit tested
// without starting the web server or connecting to MySQL.
const fs = require('fs');
const path = require('path');
const SRC = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
function fnBlock(name) {
    const i = SRC.indexOf('function ' + name + '(');
    if (i < 0) throw new Error('function not found: ' + name);
    let depth = 0;
    for (let k = SRC.indexOf('{', i); k < SRC.length; k++) {
        if (SRC[k] === '{') depth++;
        if (SRC[k] === '}' && --depth === 0) return SRC.slice(i, k + 1);
    }
}
function constBlock(name) {
    const i = SRC.indexOf('const ' + name + ' =');
    if (i < 0) throw new Error('const not found: ' + name);
    let depth = 0;
    for (let k = i; k < SRC.length; k++) {
        if ('{[('.includes(SRC[k])) depth++;
        if ('}])'.includes(SRC[k])) depth--;
        if (SRC[k] === ';' && depth === 0) return SRC.slice(i, k + 1);
    }
}
function load(fns, consts = []) {
    const code = consts.map(constBlock).concat(fns.map(fnBlock)).join('\n');
    return new Function(code + '\nreturn {' + fns.join(',') + '};')();
}
module.exports = { load };
