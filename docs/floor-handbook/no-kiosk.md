# No kiosk tablet

**What happens.** A kiosk is a tablet paired to one station: it opens on that station's screen and
knows that station's printer and scale. It is a convenience, never a requirement.

**What you do.**

1. Sign in with your own account on any browser (a laptop, a phone, another tablet).
2. Open your station from the menu: **Pick**, **Verify**, **Mix**, **Blend**, **Batch QC**,
   **Packing station**, **Logistics station**, **Labels owed**, **Scan a lot**.
3. Where the screen asks for a station name (Packing, Logistics), it fills in the default
   (`Packing 1`, `Logistics 1`). Change it to the station you are standing at. Blending uses
   `Blending`; scales and labels use `Floor` unless a kiosk says otherwise.

**What changes without the kiosk.**

- Labels go to the browser (see [no-printer.md](no-printer.md)) unless a printer is paired to the
  station name you use.
- The scale is read from the station name you use. With no reading, type the weight
  (see [no-scale.md](no-scale.md)).

**What is recorded.** The same as on the kiosk: every action carries your account, not the device's.
The server authorises each step by your role, never by the device (proven in
`backend/api/src/__tests__/c31-no-kiosk.test.ts`).
