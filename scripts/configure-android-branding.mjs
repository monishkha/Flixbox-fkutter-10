#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const assetsDir = path.join(projectRoot, 'android-assets');
const androidDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(projectRoot, 'android');

const mainDir = path.join(androidDir, 'app', 'src', 'main');
const resDir = path.join(mainDir, 'res');

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function copyAsset(assetName, destPath) {
  const srcPath = path.join(assetsDir, assetName);
  if (!fs.existsSync(srcPath)) {
    throw new Error(`Missing FlixBox Android asset: ${srcPath}`);
  }
  ensureDir(path.dirname(destPath));
  fs.copyFileSync(srcPath, destPath);
}

if (!fs.existsSync(mainDir)) {
  console.error(`[FlixBox Branding] Android project not found at: ${mainDir}`);
  process.exit(1);
}

// 1. Copy FlixBox launcher icons (legacy, round, and safe-zone adaptive foreground) across all DPI buckets
const densities = ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi'];
for (const dpi of densities) {
  const mipmapDir = path.join(resDir, `mipmap-${dpi}`);
  copyAsset(`ic_launcher_${dpi}.png`, path.join(mipmapDir, 'ic_launcher.png'));
  copyAsset(`ic_launcher_${dpi}.png`, path.join(mipmapDir, 'ic_launcher_round.png'));
  copyAsset(
    `ic_launcher_foreground_${dpi}.png`,
    path.join(mipmapDir, 'ic_launcher_foreground.png'),
  );
}

// 2. Configure Adaptive Icon XMLs + pure black background so mobile launchers never clip the logo
const anydpiDir = path.join(resDir, 'mipmap-anydpi-v26');
ensureDir(anydpiDir);
const adaptiveIconXml = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background" />
    <foreground android:drawable="@mipmap/ic_launcher_foreground" />
</adaptive-icon>
`;
fs.writeFileSync(path.join(anydpiDir, 'ic_launcher.xml'), adaptiveIconXml, 'utf8');
fs.writeFileSync(path.join(anydpiDir, 'ic_launcher_round.xml'), adaptiveIconXml, 'utf8');

// Remove any Capacitor default vector launcher foreground/background so FlixBox PNGs always win
for (const stale of [
  path.join(resDir, 'drawable-v24', 'ic_launcher_foreground.xml'),
  path.join(resDir, 'drawable', 'ic_launcher_foreground.xml'),
  path.join(resDir, 'drawable', 'ic_launcher_background.xml'),
]) {
  if (fs.existsSync(stale)) {
    fs.unlinkSync(stale);
  }
}

const valuesDir = path.join(resDir, 'values');
ensureDir(valuesDir);
fs.writeFileSync(
  path.join(valuesDir, 'ic_launcher_background.xml'),
  `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">#000000</color>
</resources>
`,
  'utf8',
);

// 3. Copy Android TV Leanback full-bleed 16:9 banners (320x180 default/mdpi + 640x360 xhdpi/xxhdpi)
copyAsset('tv_banner_320x180.png', path.join(resDir, 'drawable', 'tv_banner.png'));
copyAsset('tv_banner_320x180.png', path.join(resDir, 'drawable-mdpi', 'tv_banner.png'));
copyAsset('tv_banner_640x360.png', path.join(resDir, 'drawable-xhdpi', 'tv_banner.png'));
copyAsset('tv_banner_640x360.png', path.join(resDir, 'drawable-xxhdpi', 'tv_banner.png'));

// 4. Replace every Capacitor default splash.png with pure-black FlixBox splash artwork
if (fs.existsSync(resDir)) {
  for (const entry of fs.readdirSync(resDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('drawable')) continue;
    const splashTarget = path.join(resDir, entry.name, 'splash.png');
    if (fs.existsSync(splashTarget)) {
      const isLand = entry.name.includes('land');
      copyAsset(isLand ? 'splash_land.png' : 'splash_port.png', splashTarget);
    }
  }
}
copyAsset('splash_port.png', path.join(resDir, 'drawable', 'splash.png'));
copyAsset('splash_land.png', path.join(resDir, 'drawable-land-xxhdpi', 'splash.png'));
copyAsset('splash_port.png', path.join(resDir, 'drawable-port-xxhdpi', 'splash.png'));

// 5. Patch AndroidManifest.xml for Android Mobile + Android TV (Leanback launcher, TV banner, cleartext)
const manifestPath = path.join(mainDir, 'AndroidManifest.xml');
if (fs.existsSync(manifestPath)) {
  let manifest = fs.readFileSync(manifestPath, 'utf8');

  // Ensure Leanback & non-touchscreen features are declared as optional (works on both Mobile and Android TV)
  const leanbackFeature =
    '    <uses-feature android:name="android.software.leanback" android:required="false" />';
  const touchscreenFeature =
    '    <uses-feature android:name="android.hardware.touchscreen" android:required="false" />';

  if (!manifest.includes('android.software.leanback')) {
    manifest = manifest.replace(
      /<application\b/,
      `${leanbackFeature}\n${touchscreenFeature}\n\n    <application`,
    );
  } else if (!manifest.includes('android.hardware.touchscreen')) {
    manifest = manifest.replace(/<application\b/, `${touchscreenFeature}\n\n    <application`);
  }

  // Add android:banner="@drawable/tv_banner" and android:usesCleartextTraffic="true" to <application>
  manifest = manifest.replace(/<application\b([^>]*)>/s, (fullMatch, attrs) => {
    let nextAttrs = attrs;
    if (!nextAttrs.includes('android:banner=')) {
      nextAttrs += '\n        android:banner="@drawable/tv_banner"';
    }
    if (!nextAttrs.includes('android:usesCleartextTraffic=')) {
      nextAttrs += '\n        android:usesCleartextTraffic="true"';
    }
    if (!nextAttrs.includes('android:icon=')) {
      nextAttrs += '\n        android:icon="@mipmap/ic_launcher"';
    }
    if (!nextAttrs.includes('android:roundIcon=')) {
      nextAttrs += '\n        android:roundIcon="@mipmap/ic_launcher_round"';
    }
    return `<application${nextAttrs}>`;
  });

  // Also add android:banner="@drawable/tv_banner" to the main launcher activity for Xiaomi/Google TV launchers
  manifest = manifest.replace(/<activity\b([^>]*MainActivity[^>]*)>/s, (fullMatch, attrs) => {
    if (attrs.includes('android:banner=')) return fullMatch;
    return `<activity${attrs}\n            android:banner="@drawable/tv_banner">`;
  });

  // Add LEANBACK_LAUNCHER category alongside LAUNCHER so Android TV shows FlixBox in TV Apps row
  if (!manifest.includes('android.intent.category.LEANBACK_LAUNCHER')) {
    manifest = manifest.replace(
      /(<category\s+android:name="android\.intent\.category\.LAUNCHER"\s*\/>)/,
      '$1\n                <category android:name="android.intent.category.LEANBACK_LAUNCHER" />',
    );
  }

  fs.writeFileSync(manifestPath, manifest, 'utf8');
}

// 6. Ensure strings.xml displays "FlixBox" everywhere
const stringsPath = path.join(valuesDir, 'strings.xml');
if (fs.existsSync(stringsPath)) {
  let stringsXml = fs.readFileSync(stringsPath, 'utf8');
  stringsXml = stringsXml.replace(
    /<string name="app_name">[^<]*<\/string>/g,
    '<string name="app_name">FlixBox</string>',
  );
  stringsXml = stringsXml.replace(
    /<string name="title_activity_main">[^<]*<\/string>/g,
    '<string name="title_activity_main">FlixBox</string>',
  );
  fs.writeFileSync(stringsPath, stringsXml, 'utf8');
}

console.log('[FlixBox Branding] Applied Mobile launcher icons, Android TV 16:9 banner, splash, and Leanback manifest.');
