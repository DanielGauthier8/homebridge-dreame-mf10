# homebridge-dreame-mf10

[![verified-by-homebridge](https://img.shields.io/badge/_-verified-blueviolet?color=%23491F59&style=flat&logoColor=%23FFFFFF&logo=homebridge)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)

Homebridge plugin for the **Dreame Bladeless Tower Fan MF10** (`dreame.fan.u2519`) with native HomeKit (HAP) and optional Homebridge 2.0 Matter support.

> **Disclaimer:** This is an unofficial, community-maintained open-source plugin and is not affiliated with, endorsed by, or supported by Dreame Technology.

## Supported Features

| Feature | Dreame MIoT Property / Action | HomeKit (HAP) | Matter (Homebridge 2.0, opt-in) |
|---|---|---|---|
| **Power** | Action `siid=2, aiid=1` (`in=[{piid:1, value:1\|0}]`) | `Fanv2.Active` & `CurrentFanState` | `Fan` (`onOff`) |
| **Fan Speed (1–10)** | `siid=2, piid=4` (auto-switches to Manual mode) | `Fanv2.RotationSpeed` (0–100%, debounced) | `fanControl.percentSetting` |
| **270° Base Rotation** | `siid=2, piid=7` | `Fanv2.SwingMode` + optional `Base Rotation` switch | `270° Base Rotation` part |
| **Blade Pivot Modes** | `siid=2, piid=8` + `piid=9` (sync) + `piid=12` (staggered) | Individually toggleable switches (`Pivot Left Blade`, `Pivot Right Blade`, `Pivot Both Independent`, `Pivot Both Synchronized`, `Pivot Both Staggered`) | Matching `OnOffPlugInUnit` parts |
| **Airflow Modes** | `siid=2, piid=3` (`0`=AI, `1`=Powerful, `2`=Sleep, `3`=Manual, `7`=Natural) | `Fanv2.TargetFanState` (AI Auto / Manual) + optional `Natural`, `Sleep`, and `Powerful` switches | `fanControl.fanMode` |
| **Ambient Light** | `siid=6, piid=12` | Optional `Ambient Light` switch | `Ambient Light` part |
| **Ambient Temperature** | `siid=3, piid=2` (auto °F/°C detection) | `TemperatureSensor.CurrentTemperature` | `TemperatureSensor` part |
| **Child Lock** | `siid=6, piid=10` | `Fanv2.LockPhysicalControls` | `Child Lock` part |
| **Key Press Tone** | `siid=6, piid=7` (read on its own: `1` = on, cloud code `80001` = off) | Optional `Key Press Tone` switch | `Key Press Tone` part |

## Requirements

- **Homebridge** `>=1.8.0` or `>=2.0.0` (Homebridge 2.0+ required for optional Matter support)
- **Node.js** `22.12+`, `24`, or `26` (the current Node.js LTS lines)
- A **Dreamehome** account with email/phone and password (if you signed up with Apple/Google SSO, set an account password in the Dreamehome app under *Me -> Settings -> Account & Security -> Password*)

## Installation & Configuration

1. Install `homebridge-dreame-mf10` via the **Homebridge UI** (Plugins tab) or `npm install -g homebridge-dreame-mf10`.
2. Open **Plugins -> Dreame MF10 Bladeless Tower Fan -> Settings** in the Homebridge UI.
3. Enter your **Dreamehome email/phone**, **password**, and **region** (`us`, `eu`, `cn`, `sg`, `kr`, or `ru`).
4. Optionally enable or disable individual HomeKit toggles (**Base Rotation**, **Ambient Light**, **Key Press Tone**, **Airflow Modes**, and each of the **5 Blade Pivot** presets).
5. Save and restart Homebridge.

### HomeKit (HAP) vs Matter

The fan is exposed over HomeKit (HAP) by default. Matter is **off by default** (`enableMatter: false`) and only works on Homebridge 2.0+ with Matter turned on for the bridge. If you enable both and pair both the HAP bridge and the Matter bridge with Apple Home, the fan will appear twice, so usually choose one: set `enableHap: false` if you switch to Matter.

### Connectivity

If the Dreamehome cloud or the fan is unreachable when Homebridge starts, the plugin keeps your existing accessories and retries automatically (discovery backs off from 30 seconds up to 10 minutes; status polling continues at the normal interval). A short blip, which is common with the Dreamehome cloud, is only logged at debug level. If the fan stays unreachable for 3 minutes, one warning is logged, then an info message when it's back. The temperature sensor keeps its last real reading during an outage; if the fan hasn't reported one since Homebridge started, it shows "No Response" instead of a made-up value.

If Dreamehome rejects your email/phone or password 3 times in a row, the plugin stops trying to log in and logs an error, so it doesn't keep hitting Dreame's login. Correct the credentials in the plugin settings and restart Homebridge.

### Example `config.json`

```json
{
  "platforms": [
    {
      "platform": "DreameMF10",
      "name": "Dreame MF10",
      "username": "you@example.com",
      "password": "your-dreamehome-password",
      "country": "us",
      "scanInterval": 15,
      "temperatureUnit": "auto",
      "enableHap": true,
      "enableMatter": false,
      "exposeRotationSwitch": true,
      "exposeAmbientLightSwitch": true,
      "exposeKeyToneSwitch": true,
      "exposeModeSwitches": true,
      "exposePivotLeft": true,
      "exposePivotRight": true,
      "exposePivotBoth": true,
      "exposePivotBothSync": true,
      "exposePivotBothStaggered": true
    }
  ]
}
```

## Development & Testing

```bash
npm install
npm test
```

## Credits

- Based on [homebridge-dreame-fp10](https://github.com/iblur01/dreame-fp10-homebridge) by iblur01 (MIT): the Dreamehome cloud client and the Homebridge 2.0 HAP + Matter plugin structure are derived from that project. See [LICENSE](LICENSE) for its notice.
- Dreame MF10 (`dreame.fan.u2519`) MIoT property and action mappings based on [xmavgithub/dreame-mf10-integration](https://github.com/xmavgithub/dreame-mf10-integration) by Mauro Salvo (MIT) and empirically verified against firmware `1.8.30_1048`.

## License

[MIT](LICENSE)
