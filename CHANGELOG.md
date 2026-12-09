# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows
[Semantic Versioning](https://semver.org/).

## [0.1.1] - 2026-12-08

### Fixed

- HomeKit no longer waits on the Dreamehome cloud when you control the fan, so Homebridge stops warning that the plugin "slows down Homebridge". The tile updates at once and the command is sent in the background. If the command fails, the failure is logged and the tile goes back to its previous state.
- While a command is still on its way to the fan, a status poll no longer flips the tile back to the old value.
- Dreame's Chinese-only "device may be offline, command timed out" error (code 80001) is now logged in English.

## [0.1.0] - 2026-11-30

First public release.

### Added

- HomeKit (HAP) support for the Dreame MF10 Bladeless Tower Fan (`dreame.fan.u2519`) via the Dreamehome cloud: power, speed (1–10), AI Auto / Manual, 270° base rotation, child lock and ambient temperature.
- Optional switches for Base Rotation, Ambient Light, Key Press Tone, Natural / Sleep / Powerful airflow modes and the five blade pivot presets.
- Optional Matter support on Homebridge 2.0+ (opt-in with `enableMatter`).
- Settings screen (`config.schema.json`) for the Homebridge UI.

### Reliability

- If the Dreamehome cloud or the fan is unreachable at startup, discovery retries automatically (30 seconds, backing off to 10 minutes) and status polling keeps running.
- Cached accessories are kept when the cloud returns an empty or malformed device list, so HomeKit automations are not lost.
- A failure setting up one fan no longer stops other fans from being set up.
- Repeated polling failures are logged at debug level after the first warning.

### Notes

- Matter is off by default. Enabling both HAP and Matter and pairing both bridges shows the fan twice in Apple Home.
- Requires Node.js 22.12+, 24 or 26, and Homebridge 1.8+ or 2.x.

[0.1.1]: https://github.com/DanielGauthier8/homebridge-dreame-mf10/releases/tag/v0.1.1
[0.1.0]: https://github.com/DanielGauthier8/homebridge-dreame-mf10/releases/tag/v0.1.0
