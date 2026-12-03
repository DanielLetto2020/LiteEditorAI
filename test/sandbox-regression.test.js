'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(rootDir, 'main.js'), 'utf8');
const afterBuildSrc = fs.readFileSync(path.join(rootDir, 'scripts', 'after-all-artifact-build.js'), 'utf8');

let checks = 0;

const mainNoComments = mainSrc.replace(/^\s*\/\/.*$/gm, '');
// 1. main.js не должен вызывать appendSwitch('no-sandbox') после старта C++ Zygote (ломает .deb на Mint/Ubuntu 24+)
assert.ok(
  !/appendSwitch\(\s*['"]no-sandbox['"]\s*\)/.test(mainNoComments),
  'main.js must not call app.commandLine.appendSwitch("no-sandbox") after Zygote startup'
);
checks++;

// 2. Портативная сборка tar.gz по-прежнему оборачивается с --no-sandbox до старта бинарника
assert.ok(
  afterBuildSrc.includes('liteeditor-ai.bin') && afterBuildSrc.includes('--no-sandbox'),
  'after-all-artifact-build.js must wrap portable binary with --no-sandbox'
);
checks++;

// 3. sendTo проверяет isCrashed() и mainFrame.isDestroyed() перед wc.send
const sendToMatch = /function sendTo\(target, channel, payload\)\s*\{[\s\S]*?\n\}/.exec(mainSrc);
assert.ok(sendToMatch, 'sendTo function must exist in main.js');
assert.ok(sendToMatch[0].includes('isCrashed'), 'sendTo must guard against crashed webContents');
assert.ok(sendToMatch[0].includes('mainFrame'), 'sendTo must guard against disposed mainFrame');
checks++;

console.log(`✓ sandbox-regression: ${checks} проверок пройдено`);
