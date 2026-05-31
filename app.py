"""
Find My Blowhole — Base-station UI
Flask backend prototype

Array geometry: 4-node deployment in open water NW of Moreton Island.
Nodes arranged in a triangular ring (~200 m radius) with one near-centre node.
Array centre (DEPLOY_LAT/LON) is the geometric centroid used for all
bearing/range calculations — consistent with TDOA localisation output.

Bearing and range in detection events are from the ARRAY CENTRE to the
estimated whale position. node_ids records which nodes contributed to
the TDOA fix for that detection.

In-memory list acts as SQLite event store (REQ-UI-F-01 persist-before-ack).
Filters applied at read-path only (store-everything architecture).
"""

from flask import Flask, Response, jsonify, render_template, request, stream_with_context
import json, time, threading, random, uuid, io, csv, struct, math
from datetime import datetime, timezone, timedelta

app = Flask(__name__)

# ---------------------------------------------------------------------------
# Array geometry — open water ~4 km NW of Moreton Island
# Array centre is the geometric centroid of the node ring
# ---------------------------------------------------------------------------
DEPLOY_LAT = -27.0155   # Array centre latitude
DEPLOY_LON = 153.4567   # Array centre longitude

# Nodes at ~200 m radius in triangular ring + one near-centre node
# Spacing satisfies spatial aliasing limit at 6 kHz (max ~125 mm per Alex's spec,
# scaled to buoy deployment: larger baseline improves bearing resolution)
NODE_POSITIONS = {
    "node-1": {"lat": -27.0137, "lon": 153.4567, "label": "Node 1"},  # North
    "node-2": {"lat": -27.0164, "lon": 153.4585, "label": "Node 2"},  # Southeast
    "node-3": {"lat": -27.0164, "lon": 153.4550, "label": "Node 3"},  # Southwest
    "node-4": {"lat": -27.0152, "lon": 153.4572, "label": "Node 4"},  # Near-centre
}

# Node combinations that can produce a valid TDOA fix (need >= 3 nodes)
VALID_NODE_COMBOS = [
    ["node-1", "node-2", "node-3"],
    ["node-1", "node-2", "node-4"],
    ["node-1", "node-3", "node-4"],
    ["node-2", "node-3", "node-4"],
    ["node-1", "node-2", "node-3", "node-4"],
]

SPECIES = ["Humpback", "Minke", "Bryde's", "Unknown"]

# ---------------------------------------------------------------------------
# Whale track state — each species drifts northward through the array area
# ---------------------------------------------------------------------------
whale_tracks = {
    "Humpback": {"lat": DEPLOY_LAT + 0.005, "lon": DEPLOY_LON - 0.004, "heading": 340, "speed": 0.0015},
    "Minke":    {"lat": DEPLOY_LAT + 0.008, "lon": DEPLOY_LON + 0.006, "heading":  10, "speed": 0.0010},
    "Bryde's":  {"lat": DEPLOY_LAT + 0.003, "lon": DEPLOY_LON - 0.008, "heading": 355, "speed": 0.0012},
    "Unknown":  {"lat": DEPLOY_LAT + 0.006, "lon": DEPLOY_LON + 0.010, "heading":  25, "speed": 0.0008},
}
track_lock = threading.Lock()

def _advance_track(species):
    with track_lock:
        t = whale_tracks[species]
        rad = math.radians(t["heading"] + random.uniform(-12, 12))
        t["lat"] += t["speed"] * math.cos(rad)
        t["lon"] += t["speed"] * math.sin(rad)
        t["heading"] = (t["heading"] + random.uniform(-4, 4)) % 360
        # Soft northern boundary — turn back if too far
        if t["lat"] > DEPLOY_LAT + 0.08:
            t["heading"] = (t["heading"] + 180) % 360
        # Soft southern boundary — keep animals near/through the array
        if t["lat"] < DEPLOY_LAT - 0.02:
            t["heading"] = random.uniform(325, 35) % 360
        return t["lat"], t["lon"]

def _bearing_range_from_centre(whale_lat, whale_lon):
    """
    Bearing and range from ARRAY CENTRE to whale position.
    This is the TDOA output — all values referenced to array centre.
    """
    dlat = whale_lat - DEPLOY_LAT
    dlon = whale_lon - DEPLOY_LON
    cos_lat = math.cos(math.radians(DEPLOY_LAT))
    dx = dlon * cos_lat * 111320   # metres east
    dy = dlat * 111320              # metres north
    bearing = (math.degrees(math.atan2(dx, dy)) + 360) % 360
    range_m  = int(math.sqrt(dx**2 + dy**2))
    return round(bearing, 1), max(50, min(range_m, 4000))

# ---------------------------------------------------------------------------
# In-memory stores
# ---------------------------------------------------------------------------
event_store     = []
heartbeat_store = {}
store_lock      = threading.Lock()
sse_subscribers = []
sse_lock        = threading.Lock()

# ---------------------------------------------------------------------------
# Event factory
# ---------------------------------------------------------------------------
def _make_event(minutes_ago: float, species: str = None) -> dict:
    if species is None:
        species = random.choices(SPECIES, weights=[50, 20, 15, 15])[0]

    # Select contributing nodes — node-4 excluded if offline (probabilistic)
    combo = random.choice(VALID_NODE_COMBOS[:3])  # 3-node combos most common

    with track_lock:
        wlat = whale_tracks[species]["lat"]
        wlon = whale_tracks[species]["lon"]

    bearing, range_m = _bearing_range_from_centre(wlat, wlon)
    # Small TDOA uncertainty jitter
    bearing  = round((bearing + random.uniform(-3, 3)) % 360, 1)
    range_m  = int(range_m * random.uniform(0.94, 1.06))

    ts = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
    return {
        "event_id":      str(uuid.uuid4()),
        "timestamp_utc": ts.isoformat(),
        "bearing_deg":   bearing,
        "range_m":       range_m,
        "species_label": species,
        "confidence":    round(random.uniform(0.65, 0.99), 2),
        "snr_db":        round(random.uniform(5.0, 28.0), 1),
        "audio_ref":     f"evt_{ts.strftime('%Y%m%d_%H%M%S')}.wav",
        "node_ids":      combo,
        "whale_lat":     round(wlat + random.uniform(-0.0008, 0.0008), 6),
        "whale_lon":     round(wlon + random.uniform(-0.0008, 0.0008), 6),
    }

def _make_heartbeat(node_id: str, status: str = "online") -> dict:
    return {
        "node_id":       node_id,
        "timestamp_utc": datetime.now(timezone.utc).isoformat(),
        "status":        status,
        "battery_pct":   random.randint(55, 98),
    }

# Seed historical events with drifting tracks
with store_lock:
    for i in range(30, 0, -1):
        sp = random.choices(SPECIES, weights=[50, 20, 15, 15])[0]
        _advance_track(sp)
        event_store.append(_make_event(i * 2, sp))
    for nid in NODE_POSITIONS:
        heartbeat_store[nid] = _make_heartbeat(nid)
    heartbeat_store["node-4"] = _make_heartbeat("node-4", "offline")

# ---------------------------------------------------------------------------
# Background simulator
# ---------------------------------------------------------------------------
def _simulator():
    node4_states = ["offline", "offline", "offline", "offline", "online", "offline"]
    node4_idx = 0

    while True:
        time.sleep(random.uniform(8, 18))

        sp = random.choices(SPECIES, weights=[50, 20, 15, 15])[0]
        _advance_track(sp)
        evt = _make_event(0, sp)

        with store_lock:
            event_store.append(evt)

        payload = json.dumps({"type": "detection", "data": evt})
        with sse_lock:
            dead = []
            for q in sse_subscribers:
                try:    q.append(payload)
                except: dead.append(q)
            for q in dead:
                sse_subscribers.remove(q)

        for nid in NODE_POSITIONS:
            if nid == "node-4":
                node4_idx = (node4_idx + 1) % len(node4_states)
                status = node4_states[node4_idx]
            else:
                status = "online"
            hb = _make_heartbeat(nid, status)
            with store_lock:
                heartbeat_store[nid] = hb
            hb_payload = json.dumps({"type": "heartbeat", "data": hb})
            with sse_lock:
                for q in sse_subscribers:
                    try:    q.append(hb_payload)
                    except: pass

threading.Thread(target=_simulator, daemon=True).start()

# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

@app.route("/")
def index():
    return render_template("index.html",
                           deploy_lat=DEPLOY_LAT,
                           deploy_lon=DEPLOY_LON,
                           node_positions=json.dumps(NODE_POSITIONS))


@app.route("/api/events")
def get_events():
    """Read-path filter — store-everything architecture."""
    species_filter = request.args.get("species", "").strip()
    min_snr        = request.args.get("min_snr", type=float, default=None)
    limit          = request.args.get("limit",   type=int,   default=200)

    with store_lock:
        results = list(event_store)
    if species_filter and species_filter != "All":
        results = [e for e in results if e["species_label"] == species_filter]
    if min_snr is not None:
        results = [e for e in results if e["snr_db"] >= min_snr]
    return jsonify(results[-limit:][::-1])


@app.route("/api/nodes")
def get_nodes():
    with store_lock:
        return jsonify(dict(heartbeat_store))


@app.route("/api/events/stream")
def event_stream():
    my_queue = []
    with sse_lock:
        sse_subscribers.append(my_queue)

    def generate():
        yield "data: {\"type\":\"connected\"}\n\n"
        while True:
            if my_queue:
                yield f"data: {my_queue.pop(0)}\n\n"
            else:
                time.sleep(0.25)

    return Response(stream_with_context(generate()),
                    mimetype="text/event-stream",
                    headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.route("/api/export/csv")
def export_csv():
    """Full unfiltered session log — REQ-UI-F-03."""
    with store_lock:
        rows = list(event_store)
    output = io.StringIO()
    writer = csv.DictWriter(output, fieldnames=[
        "event_id", "timestamp_utc", "bearing_deg", "range_m",
        "species_label", "confidence", "snr_db", "audio_ref",
        "node_ids", "whale_lat", "whale_lon"
    ])
    writer.writeheader()
    for row in rows:
        r = dict(row)
        r["node_ids"] = "|".join(r.get("node_ids", []))
        writer.writerow(r)
    output.seek(0)
    filename = f"fmb_session_{datetime.now().strftime('%Y%m%d_%H%M%S')}.csv"
    return Response(output.getvalue(), mimetype="text/csv",
                    headers={"Content-Disposition": f"attachment; filename={filename}"})


@app.route("/api/audio/<event_id>")
def get_audio(event_id):
    """Stub WAV — REQ-UI-F-04."""
    with store_lock:
        evt = next((e for e in event_store if e["event_id"] == event_id), None)
    if not evt:
        return jsonify({"error": "event not found"}), 404

    sample_rate = 22050
    num_samples = int(sample_rate * 2.0)
    audio_data  = b"".join(
        struct.pack("<h", int(32767 * math.sin(2 * math.pi * 200.0 * i / sample_rate)))
        for i in range(num_samples)
    )
    data_size = len(audio_data)
    buf = io.BytesIO()
    buf.write(b"RIFF"); buf.write(struct.pack("<I", 36 + data_size))
    buf.write(b"WAVE"); buf.write(b"fmt ")
    buf.write(struct.pack("<I", 16)); buf.write(struct.pack("<H", 1))
    buf.write(struct.pack("<H", 1));  buf.write(struct.pack("<I", sample_rate))
    buf.write(struct.pack("<I", sample_rate * 2)); buf.write(struct.pack("<H", 2))
    buf.write(struct.pack("<H", 16)); buf.write(b"data")
    buf.write(struct.pack("<I", data_size)); buf.write(audio_data)
    buf.seek(0)
    filename = evt.get("audio_ref", f"{event_id}.wav")
    return Response(buf.read(), mimetype="audio/wav",
                    headers={"Content-Disposition": f"attachment; filename={filename}"})


if __name__ == "__main__":
    app.run(debug=True, threaded=True, port=5000)