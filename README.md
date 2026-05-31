# Find My Blowhole — Base Station UI

A web-based operator dashboard for a distributed hydrophone-buoy network used to detect and localise cetacean vocalisations.

The interface provides a live track map, per-species detection log, node status monitoring, SNR and species filtering, CSV export, and per-detection WAV audio playback.

**All data in this prototype is simulated.** Detection events, node heartbeats, whale tracks, and audio segments are generated at runtime. No hardware or live data stream is connected.

Built with Python/Flask and Leaflet.js. Developed with AI assistance.

## Running

```bash
pip install flask
python app.py
# http://localhost:5000
```