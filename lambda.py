import json
import boto3
from decimal import Decimal
from datetime import datetime, timezone

dynamodb = boto3.resource('dynamodb', region_name='ap-southeast-2')
table = dynamodb.Table('JalMitraCore')

# Demo acceleration: 150x compresses a ~2.5 hr tanker unload into ~45 seconds on stage
DEMO_SPEED_MULTIPLIER = Decimal("150")
TANK_CAPACITY_L = Decimal("10000")

# Default Cluster B4 state
DEFAULT_STATE = {
    "PK": "CLUSTER#B4",
    "SK": "LIVE_STATE",
    "status": "IDLE",
    "municipal_water": "WAITING",
    "cluster_lead": "OAKWOOD",
    "vendor": "Suresh Tankers (+91-9876543210)",
    "bulk_rate": 950,
    "tamper_alert": {"active": False},
    "sensor_offline_alert": {"active": False},
    "buildings": {
        "OAKWOOD": {"name": "Oakwood Apts", "sump_pct": 18, "vote": "PENDING", "ordered_l": 10000, "measured_l": 0},
        "GREENVIEW": {"name": "Greenview Towers", "sump_pct": 22, "vote": "PENDING", "ordered_l": 10000, "measured_l": 0},
        "SUNSHINE": {"name": "Sunshine Residency", "sump_pct": 75, "vote": "PENDING", "ordered_l": 0, "measured_l": 0},
        "METRO": {"name": "Metro Heights", "sump_pct": 30, "vote": "PENDING", "ordered_l": 10000, "measured_l": 0}
    },
    "audit_log": []
}

def get_state():
    res = table.get_item(Key={"PK": "CLUSTER#B4", "SK": "LIVE_STATE"})
    if "Item" not in res:
        table.put_item(Item=DEFAULT_STATE)
        return json.loads(json.dumps(DEFAULT_STATE))
    return res["Item"]

def handle_iot_telemetry(event):
    building_id = event.get("building_id", "OAKWOOD")
    flow_lpm = float(event.get("flow_lpm", 0.0))
    interval_sec = float(event.get("interval_sec", 3.0))
    sump_level_cm = Decimal(str(event.get("sump_level_cm", 36.0)))

    state = get_state()

    # Calculate sump level change since previous telemetry tick
    prev_sump_cm = Decimal(str(state.get("last_sump_cm", sump_level_cm)))
    sump_rise_cm = sump_level_cm - prev_sump_cm
    state["last_sump_cm"] = sump_level_cm

    # Record live sensor telemetry fields & clear offline alert since sensor just pinged
    state["live_flow_lpm"] = Decimal(str(round(flow_lpm, 1)))
    state["active_sensor_building"] = building_id
    state["last_sensor_ping"] = datetime.now(timezone.utc).isoformat()
    state["sensor_offline_alert"] = {"active": False}

    # --- FRAUD RULE 1: Air-Pumping / Pressure Spike Detection ---
    # High flow burst (> 80 L/min) with near-zero physical sump level rise (< 0.2 cm)
    is_air_pumping = (flow_lpm > 80.0 and sump_rise_cm < Decimal("0.2"))

    if is_air_pumping:
        state["tamper_alert"] = {
            "active": True,
            "type": "AIR_PUMPING_DETECTED",
            "severity": "CRITICAL",
            "message": f"FRAUD ALERT: {round(flow_lpm, 1)} L/min flow spike with 0 cm sump rise! Air-pumping / bypassed meter detected — billing frozen.",
            "detected_at": datetime.now(timezone.utc).isoformat()
        }
        # Save alert state immediately and DO NOT credit air as delivered water
        table.put_item(Item=state)
        return {
            "statusCode": 200,
            "body": json.dumps({"ok": True, "alert": "AIR_PUMPING_DETECTED", "flow_lpm": flow_lpm})
        }
    else:
        state["tamper_alert"] = {"active": False}

    # Accelerated liters delivered during this 3-second interval
    raw_liters = (Decimal(str(flow_lpm)) / Decimal("60")) * Decimal(str(interval_sec))
    liters_delta = round(raw_liters * DEMO_SPEED_MULTIPLIER, 2)

    # Threshold 1: Bulk Tanker Unloading (> 60 L/min)
    if flow_lpm > 60.0:
        state["status"] = "UNLOADING"
        if building_id in state.get("buildings", {}):
            bldg = state["buildings"][building_id]
            ordered_l = Decimal(str(bldg.get("ordered_l", 10000)))

            if "base_sump_pct" not in bldg:
                bldg["base_sump_pct"] = Decimal(str(bldg.get("sump_pct", 18)))
            base_pct = Decimal(str(bldg["base_sump_pct"]))

            current_measured = Decimal(str(bldg.get("measured_l", 0)))
            new_measured = min(ordered_l, current_measured + liters_delta)
            bldg["measured_l"] = new_measured

            added_pct = (new_measured / TANK_CAPACITY_L) * Decimal("100")
            bldg["sump_pct"] = min(Decimal("100"), round(base_pct + added_pct))

            shortfall = max(Decimal("0"), ordered_l - new_measured)
            bulk_rate = Decimal(str(state.get("bulk_rate", 950)))
            payable = round((new_measured / Decimal("10000")) * bulk_rate) if ordered_l > 0 else 0

            state["live_audit"] = {
                "building": bldg.get("name", building_id),
                "ordered_l": ordered_l,
                "measured_l": new_measured,
                "shortfall_l": shortfall,
                "estimated_payable": Decimal(str(payable))
            }

    # Threshold 2: Municipal Supply Active (> 15 L/min and <= 60 L/min)
    elif flow_lpm > 15.0:
        state["municipal_water"] = "FLOWING"
        if state.get("status") in ("IDLE", "POLLING"):
            state["status"] = "MUNICIPAL_ACTIVE"

    # Threshold 3: Flow stopped (<= 15 L/min) after unloading
    else:
        if state.get("status") == "UNLOADING":
            state["status"] = "VERIFIED"

    table.put_item(Item=state)

    return {
        "statusCode": 200,
        "body": json.dumps({"ok": True, "flow_lpm": flow_lpm, "status": state["status"]})
    }

def lambda_handler(event, context):
    # Route 1: Triggered directly by AWS IoT Core Rule
    if "flow_lpm" in event and "requestContext" not in event:
        return handle_iot_telemetry(event)

    # Route 2: Triggered by HTTP Function URL (React Dashboard)
    path = event.get("rawPath", "/")
    method = event.get("requestContext", {}).get("http", {}).get("method", "GET")

    if method == "OPTIONS":
        return {"statusCode": 200, "body": ""}

    state = get_state()

    # Button 1: Simulate 6:30 AM Cron
    if path.endswith("/demo/trigger-cron"):
        state = json.loads(json.dumps(DEFAULT_STATE))
        state["status"] = "POLLING"
        state["municipal_water"] = "MISSED"
        state["buildings"]["OAKWOOD"]["vote"] = "YES"
        state["buildings"]["GREENVIEW"]["vote"] = "YES"
        state["buildings"]["SUNSHINE"]["vote"] = "NO"
        state["buildings"]["METRO"]["vote"] = "WAITING"
        table.put_item(Item=state)

    # Button 2: Fast-Forward 30m Cutoff
    elif path.endswith("/demo/force-cutoff"):
        state["status"] = "EN_ROUTE"
        if state["buildings"]["METRO"]["vote"] == "WAITING":
            state["buildings"]["METRO"]["vote"] = "YES"
        state["eta_mins"] = 14
        table.put_item(Item=state)

    # Button 3: Simulate Tanker Unload
    elif path.endswith("/demo/simulate-unload"):
        state["status"] = "VERIFIED"
        state["buildings"]["OAKWOOD"]["measured_l"] = 9150
        state["buildings"]["GREENVIEW"]["measured_l"] = 9800
        state["buildings"]["METRO"]["measured_l"] = 10000
        state["audit_log"] = [
            {"building": "Oakwood Apts", "ordered": 10000, "measured": 9150, "shortfall": 850, "payable": 869, "saved": 431},
            {"building": "Greenview Towers", "ordered": 10000, "measured": 9800, "shortfall": 200, "payable": 931, "saved": 369},
            {"building": "Metro Heights", "ordered": 10000, "measured": 10000, "shortfall": 0, "payable": 950, "saved": 350}
        ]
        table.put_item(Item=state)

    # --- FRAUD RULE 2: Sensor Offline Heartbeat Check (last_sensor_ping > 15s) ---
    last_ping_str = state.get("last_sensor_ping")
    if last_ping_str and state.get("status") in ("UNLOADING", "MUNICIPAL_ACTIVE"):
        try:
            last_ping = datetime.fromisoformat(last_ping_str)
            seconds_since_ping = (datetime.now(timezone.utc) - last_ping).total_seconds()
            if seconds_since_ping > 15:
                state["sensor_offline_alert"] = {
                    "active": True,
                    "seconds_offline": int(seconds_since_ping),
                    "message": f"SENSOR OFFLINE: No heartbeat from {state.get('active_sensor_building', 'OAKWOOD')} for {int(seconds_since_ping)}s mid-delivery! Check pipe/meter connection."
                }
            else:
                state["sensor_offline_alert"] = {"active": False}
        except ValueError:
            pass

    return {
        "statusCode": 200,
        "headers": {"Content-Type": "application/json"},
        "body": json.dumps(state, default=str)
    }