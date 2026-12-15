# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows
[Semantic Versioning](https://semver.org/).

## [1.0.1] - 2026-12-14

### Fixed

- The temperature sensor no longer shows 0 °C (32 °F in a Fahrenheit Home app) when the fan hasn't reported a reading, for example when it's offline at startup. It now shows "No Response" until the first real reading, and keeps the last real reading if the fan drops offline later.

## [1.0.0] - 2026-12-11

First stable release, now that the plugin is verified by Homebridge. No settings changed; updating from 0.1.x needs no action.

### Changed

- A wrong email/phone or password is no longer retried forever. After Dreamehome rejects the login 3 times in a row, the plugin stops trying and logs an error asking you to correct the credentials and restart Homebridge. Network errors and Dreame outages are still retried as before. (Suggested by the Homebridge team during verification.)
- A brief moment where the fan can't be reached is now logged at debug level only. A warning is logged once the fan has been unreachable for 3 minutes, and a rejected login is reported straight away.
- README: added the "Verified by Homebridge" badge.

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

[1.0.1]: https://github.com/DanielGauthier8/homebridge-dreame-mf10/releases/tag/v1.0.1
[1.0.0]: https://github.com/DanielGauthier8/homebridge-dreame-mf10/releases/tag/v1.0.0
[0.1.1]: https://github.com/DanielGauthier8/homebridge-dreame-mf10/releases/tag/v0.1.1
[0.1.0]: https://github.com/DanielGauthier8/homebridge-dreame-mf10/releases/tag/v0.1.0
