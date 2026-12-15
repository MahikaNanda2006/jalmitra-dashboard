import { useState, useEffect, useRef, useCallback } from 'react';
import './App.css';
import ClusterMap from './components/ClusterMap';
import SplitInvoiceModal from './components/SplitInvoiceModal';
import type {
  Building,
  ClusterConfig,
  ClusterId,
  PoolState,
  WhatsAppLog,
} from './types';
import {
  CLUSTERS,
  CLUSTER_LIST,
  CUT_THRESHOLD_LPM,
  DEMO_SPEEDUP,
  FULL_SUMP,
  LOCAL_FLOW_LPM,
  SAVINGS_PER_KL,
  SHORT_LITERS,
  TANKER,
  WAIT_FOR_WOKWI_SECS,
  makeBaseBuildings,
  makeInitialLogs,
  makeNormalBuildings,
  nowTime,
} from './types';
import {
  generateAndSendInvoicePdf,
} from './utils/invoicePdf';

const TELEGRAM_BOT_TOKEN = '8796210486:AAFl76LwlAuwdQHc8dGZ1-Ufid0XTw8iPgo';
const TELEGRAM_CHAT_ID = '-1005768127986';

const sendToTelegram = (sender: string, message: string, clusterCode?: string) => {
  const prefix = clusterCode ? `[${clusterCode}] ` : '';
  fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: TELEGRAM_CHAT_ID,
      text: `🤖 *${prefix}${sender}*\n${message}`,
      parse_mode: 'Markdown',
    }),
  }).catch((err) => console.error('Telegram error:', err));
};

interface ClusterSnapshot {
  poolState: PoolState;
  pollSecondsLeft: number;
  tankerPlate: string;
  fraudMode: boolean;
  shortStop: boolean;
  telemetrySource: 'LIVE_SENSOR' | 'LOCAL_FALLBACK';
  buildings: Building[];
  waLogs: WhatsAppLog[];
  tankerTotal: number;
  phase: 'IDLE' | 'EN_ROUTE' | 'UNLOAD';
  unloadSource: 'WAIT' | 'LIVE' | 'LOCAL';
  localLock: boolean;
  vendorCut: boolean;
  bookingPromptSent: boolean;
}

const sumpFor = (b: Building, delivered: number) =>
  b.orderedLiters > 0
    ? Math.round(b.startSump + Math.min(1, delivered / b.orderedLiters) * (FULL_SUMP - b.startSump))
    : b.sumpPercent;

const targetFor = (b: Building, fraud: boolean, fraudTargetId: string) =>
  fraud && b.id === fraudTargetId ? Math.max(0, b.orderedLiters - SHORT_LITERS) : b.orderedLiters;

// Sequential fill: one tanker total is poured into the opted-in societies in order.
// Uses Math.max monotonic protection so momentary 0 L/min sensor gaps never drop sump bars.
const applyTanker = (
  list: Building[],
  total: number,
  fraud: boolean,
  flowNow: number,
  fraudTargetId: string
): Building[] => {
  let remaining = total;
  let currentTaken = false;
  return list.map((b) => {
    if (b.optInStatus !== 'OPTED_IN' || b.orderedLiters <= 0) return { ...b, flowLpm: 0 };
    const target = targetFor(b, fraud, fraudTargetId);
    const computedDelivered = Math.min(target, Math.max(0, remaining));
    const delivered = Math.max(b.deliveredLiters, computedDelivered);
    remaining -= computedDelivered;
    const done = delivered >= target;

    let status: Building['pipelineStatus'];
    let flow = 0;
    if (done) {
      status = fraud && b.id === fraudTargetId ? 'DISPUTED' : 'VERIFIED';
    } else if (!currentTaken) {
      currentTaken = true;
      status = 'UNLOADING';
      flow = flowNow;
    } else {
      status = 'TANKER_EN_ROUTE';
    }
    const nextSump = Math.max(b.sumpPercent, sumpFor(b, delivered));
    return {
      ...b,
      deliveredLiters: delivered,
      sumpPercent: nextSump,
      flowLpm: flow,
      pipelineStatus: status,
    };
  });
};

export default function App() {
  const [activeClusterId, setActiveClusterId] = useState<ClusterId>('B4');
  const activeCluster: ClusterConfig = CLUSTERS[activeClusterId];

  const [poolState, setPoolState] = useState<PoolState>('IDLE');
  const [pollSecondsLeft, setPollSecondsLeft] = useState<number>(0);
  const [tankerPlate, setTankerPlate] = useState<string>('—');
  const [apiMode, setApiMode] = useState<'DEMO' | 'LIVE'>('LIVE');
  const [liveEndpoint, setLiveEndpoint] = useState<string>(
    'https://6nuvqllduy6q7jyqg4dwnhuztq0klllm.lambda-url.ap-southeast-2.on.aws'
  );
  const [syncStatus, setSyncStatus] = useState<string>('Ready');
  const [fraudMode, setFraudMode] = useState<boolean>(false);
  const [shortStop, setShortStop] = useState<boolean>(false);
  const [telemetrySource, setTelemetrySource] = useState<'LIVE_SENSOR' | 'LOCAL_FALLBACK'>('LOCAL_FALLBACK');
  const [liveSensorFlow, setLiveSensorFlow] = useState<number | null>(null);
  const [invoiceModalOpen, setInvoiceModalOpen] = useState<boolean>(false);
  const [invoiceTimestamp, setInvoiceTimestamp] = useState<string>('');

  const [buildings, setBuildings] = useState<Building[]>(() => makeBaseBuildings(CLUSTERS.B4));
  const [waLogs, setWaLogs] = useState<WhatsAppLog[]>(() => [
    {
      id: 'w-init',
      time: nowTime(),
      sender: 'JalMitra Bot',
      message: 'Cluster #B4 telemetry active. Monitoring municipal inlet pressure & sump levels across 4 societies.',
      direction: 'OUTBOUND',
    },
  ]);

  const idCounter = useRef(0);
  const timeouts = useRef<number[]>([]);
  const liveFlowRef = useRef(0);
  const tankerTotal = useRef(0); // total litres poured by the tanker so far
  const localLock = useRef(false); // true only during 3b (scripted fraud): Wokwi ignored
  const vendorCut = useRef(false);
  const zeroTicks = useRef(0);
  const waitTicks = useRef(0);
  const checkId = useRef(0); // cancels a pending button-1 sensor read if Reset/another button is pressed
  // Which stage is allowed to read Wokwi flow: none (IDLE), waiting for tanker (EN_ROUTE), or unloading (UNLOAD)
  const phaseRef = useRef<'IDLE' | 'EN_ROUTE' | 'UNLOAD'>('IDLE');
  // Where unload flow comes from: waiting for Wokwi, Wokwi live, or scripted local
  const unloadSource = useRef<'WAIT' | 'LIVE' | 'LOCAL'>('WAIT');
  const clusterSnapshots = useRef<Partial<Record<ClusterId, ClusterSnapshot>>>({});
  const invoiceSentRef = useRef<boolean>(false);

  // Telegram polling & live state refs
  const lastUpdateId = useRef<number>(0);
  const bootTimestampSec = useRef<number>(Math.floor(Date.now() / 1000));
  const poolStateRef = useRef<PoolState>(poolState);
  poolStateRef.current = poolState;
  const buildingsRef = useRef<Building[]>(buildings);
  buildingsRef.current = buildings;
  const activeClusterRef = useRef<ClusterConfig>(activeCluster);
  activeClusterRef.current = activeCluster;
  const bookingPromptSentRef = useRef<boolean>(false);

  const addLog = useCallback((sender: string, message: string, direction: 'OUTBOUND' | 'INBOUND') => {
    idCounter.current += 1;
    const entry: WhatsAppLog = { id: `w-${Date.now()}-${idCounter.current}`, time: nowTime(), sender, message, direction };
    setWaLogs((logs) => [entry, ...logs]);

    if (direction === 'OUTBOUND') {
      sendToTelegram(sender, message, activeClusterRef.current.code);
    }
  }, []);

  const clearScheduled = useCallback(() => {
    timeouts.current.forEach((t) => window.clearTimeout(t));
    timeouts.current = [];
  }, []);
  useEffect(() => clearScheduled, [clearScheduled]);

  // NEVER add custom Content-Type headers to fetch POST calls (triggers CORS preflight on Lambda Function URLs)
  const callBackend = useCallback((path: string) => {
    if (!activeClusterRef.current.isLiveLambda || apiMode !== 'LIVE' || !liveEndpoint.trim()) return;
    const cleanBase = liveEndpoint.trim().replace(/\/+$/, '');
    setSyncStatus(`Sending ${path}...`);
    fetch(`${cleanBase}${path}`, { method: 'POST' })
      .then((res) => setSyncStatus(res.ok ? `Connected • 200 OK (${path})` : `HTTP ${res.status} on ${path}`))
      .catch(() => setSyncStatus(`CORS/Network blocked on ${path}`));
  }, [apiMode, liveEndpoint]);

  // One-off read of the Wokwi sensor number (used by button 1). Returns null if unavailable.
  const readSensor = async (): Promise<number | null> => {
    if (!activeClusterRef.current.isLiveLambda || apiMode !== 'LIVE' || !liveEndpoint.trim()) return null;
    const cleanBase = liveEndpoint.trim().replace(/\/+$/, '');
    try {
      const res = await fetch(`${cleanBase}/state`);
      if (!res.ok) return null;
      const data = await res.json();
      const v = parseFloat(data.live_flow_lpm);
      return Number.isFinite(v) ? v : null;
    } catch {
      return null;
    }
  };

  const takeLocalControl = useCallback(() => {
    checkId.current += 1;
    liveFlowRef.current = 0;
    tankerTotal.current = 0;
    vendorCut.current = false;
    zeroTicks.current = 0;
    waitTicks.current = 0;
    unloadSource.current = 'WAIT';
    phaseRef.current = 'IDLE';
    setShortStop(false);
    setTelemetrySource('LOCAL_FALLBACK');
  }, []);

  const handleClusterSwitch = (nextId: ClusterId) => {
    if (nextId === activeClusterId) return;
    clearScheduled();
    checkId.current += 1;

    // Save current cluster snapshot
    clusterSnapshots.current[activeClusterId] = {
      poolState,
      pollSecondsLeft,
      tankerPlate,
      fraudMode,
      shortStop,
      telemetrySource,
      buildings,
      waLogs,
      tankerTotal: tankerTotal.current,
      phase: phaseRef.current,
      unloadSource: unloadSource.current,
      localLock: localLock.current,
      vendorCut: vendorCut.current,
      bookingPromptSent: bookingPromptSentRef.current,
    };

    const nextCluster = CLUSTERS[nextId];
    const saved = clusterSnapshots.current[nextId];
    if (saved) {
      setPoolState(saved.poolState);
      setPollSecondsLeft(saved.pollSecondsLeft);
      setTankerPlate(saved.tankerPlate);
      setFraudMode(saved.fraudMode);
      setShortStop(saved.shortStop);
      setTelemetrySource(saved.telemetrySource);
      setBuildings(saved.buildings);
      setWaLogs(saved.waLogs);
      tankerTotal.current = saved.tankerTotal;
      phaseRef.current = saved.phase;
      unloadSource.current = saved.unloadSource;
      localLock.current = saved.localLock;
      vendorCut.current = saved.vendorCut;
      bookingPromptSentRef.current = saved.bookingPromptSent;
    } else {
      setPoolState('IDLE');
      setPollSecondsLeft(0);
      setTankerPlate('—');
      setFraudMode(false);
      setShortStop(false);
      setTelemetrySource('LOCAL_FALLBACK');
      setBuildings(makeBaseBuildings(nextCluster));
      setWaLogs(makeInitialLogs(nextCluster));
      tankerTotal.current = 0;
      phaseRef.current = 'IDLE';
      unloadSource.current = nextCluster.isLiveLambda ? 'WAIT' : 'LOCAL';
      localLock.current = false;
      vendorCut.current = false;
      bookingPromptSentRef.current = false;
    }
    zeroTicks.current = 0;
    waitTicks.current = 0;
    setSyncStatus(
      nextCluster.isLiveLambda ? 'Ready' : `Simulated Cluster (${nextCluster.code})`
    );
    setActiveClusterId(nextId);
  };

  // 1. Poll GET /state every 3s for CLUSTER#B4 (bound to live AWS Lambda / Wokwi).
  useEffect(() => {
    if (!activeCluster.isLiveLambda || apiMode !== 'LIVE' || !liveEndpoint.trim()) return;
    const cleanBase = liveEndpoint.trim().replace(/\/+$/, '');

    const pollInterval = setInterval(async () => {
      if (localLock.current) {
        setSyncStatus('Local demo running • Wokwi ignored (press Reset to hand back)');
        return;
      }
      try {
        const res = await fetch(`${cleanBase}/state`);
        if (!res.ok) {
          setTelemetrySource('LOCAL_FALLBACK');
          setSyncStatus(`Poll HTTP ${res.status} (/state)`);
          return;
        }
        const data = await res.json();
        if (localLock.current) return; // lock may have been set while this request was in flight
        const liveFlow = parseFloat(data.live_flow_lpm ?? '0') || 0;
        liveFlowRef.current = liveFlow;
        setLiveSensorFlow(liveFlow);
        const phase = phaseRef.current;

        // Not in a tanker stage: show live Wokwi reading & mark telemetry live, without taking over
        if (phase === 'IDLE') {
          setTelemetrySource('LIVE_SENSOR');
          setSyncStatus(`Connected • 200 OK (/state, sensor ${liveFlow} L/min)`);
          return;
        }

        // Button 2 done: tanker en route. Wokwi starting to stream = tanker unloading begins.
        if (phase === 'EN_ROUTE') {
          setTelemetrySource('LIVE_SENSOR');
          if (liveFlow <= 0) {
            setSyncStatus('Connected • 200 OK (/state, waiting for Wokwi tanker flow)');
            return;
          }
          phaseRef.current = 'UNLOAD';
          unloadSource.current = 'LIVE';
          tankerTotal.current = 0;
          zeroTicks.current = 0;
          setPoolState('UNLOADING');
          setPollSecondsLeft(0);
          addLog(
            'IoT Sensor (ESP32)',
            `📡 Tanker ${TANKER} manifold connected. Streaming live YF-DN40 flow pulses into ${activeCluster.code} sumps...`,
            'OUTBOUND'
          );
        }

        // Button 3: waiting for Wokwi to start streaming
        if (unloadSource.current === 'WAIT') {
          if (liveFlow <= 0) {
            setSyncStatus('Unload started • waiting for Wokwi flow...');
            return;
          }
          unloadSource.current = 'LIVE';
        }

        if (unloadSource.current === 'LOCAL') return; // button 3 fell back to the scripted flow

        setTelemetrySource('LIVE_SENSOR');
        setSyncStatus(`Live ESP32 Sync • ${liveFlow} L/min`);
        if (data.vendor) setTankerPlate(String(data.vendor));
      } catch (err) {
        setTelemetrySource('LOCAL_FALLBACK');
        setSyncStatus(`Poll error: ${err instanceof Error ? err.message : 'Network/CORS'}`);
      }
    }, 3000);

    return () => clearInterval(pollInterval);
  }, [activeCluster.isLiveLambda, activeCluster.code, apiMode, liveEndpoint, addLog]);

  // 2a. Poll countdown
  useEffect(() => {
    if (poolState !== 'POLLING') return;
    const t = setInterval(() => setPollSecondsLeft((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(t);
  }, [poolState]);

  // 2b. Unload tick (every 1s): pour the tanker flow in, society by society
  useEffect(() => {
    if (poolState !== 'UNLOADING') return;
    const t = setInterval(() => {
      let flow = 0;
      if (!vendorCut.current) {
        if (unloadSource.current === 'WAIT') {
          waitTicks.current += 1;
          if (waitTicks.current >= WAIT_FOR_WOKWI_SECS) {
            unloadSource.current = 'LOCAL'; // no Wokwi flow arrived: scripted fallback
            setTelemetrySource('LOCAL_FALLBACK');
          }
        } else if (unloadSource.current === 'LOCAL') {
          flow = LOCAL_FLOW_LPM;
        } else {
          flow = liveFlowRef.current;
        }
      }
      if (flow > 0) {
        tankerTotal.current += flow * DEMO_SPEEDUP;
        zeroTicks.current = 0;
      } else if (tankerTotal.current > 0) {
        zeroTicks.current += 1;
        if (zeroTicks.current >= 5) setShortStop(true); // flow died before everyone was filled
      }
      setBuildings((prev) =>
        applyTanker(prev, tankerTotal.current, fraudMode, flow, activeCluster.fraudTargetId)
      );
    }, 1000);
    return () => clearInterval(t);
  }, [poolState, fraudMode, activeCluster.fraudTargetId]);

  // 2c. Completion -> VERIFIED or DISPUTED + Auto-Send PDF to Telegram
  useEffect(() => {
    if (poolState !== 'UNLOADING' || tankerTotal.current <= 0) return;
    const opted = buildings.filter((b) => b.optInStatus === 'OPTED_IN' && b.orderedLiters > 0);
    if (opted.length === 0) return;
    const allDone = opted.every((b) =>
      b.deliveredLiters >= targetFor(b, fraudMode, activeCluster.fraudTargetId)
    );
    if (!allDone && !shortStop) return;

    phaseRef.current = 'IDLE';

    const totalOrd = buildings.reduce((s, b) => s + b.orderedLiters, 0);
    const totalDel = buildings.reduce((s, b) => s + b.deliveredLiters, 0);
    const saved = Math.round((totalOrd / 1000) * SAVINGS_PER_KL);
    const shorted = opted.filter((b) => b.deliveredLiters < b.orderedLiters);

    let finalState: PoolState;
    let finalBuildings: Building[];

    if (shorted.length > 0) {
      const first = shorted[0];
      const deficit = shorted.reduce((s, b) => s + (b.orderedLiters - b.deliveredLiters), 0);
      const withheld = Math.round((deficit / 1000) * SAVINGS_PER_KL);
      finalBuildings = buildings.map((b) =>
        shorted.some((s) => s.id === b.id)
          ? { ...b, flowLpm: 0, pipelineStatus: 'DISPUTED' }
          : { ...b, flowLpm: 0 }
      );
      finalState = 'DISPUTED';
      setBuildings(finalBuildings);
      setPoolState(finalState);
      addLog(
        'AuditLambda (FRAUD ALERT)',
        `🚨 SHORT-DELIVERY DETECTED by ESP32 flow meter! ${first.name} received ${first.deliveredLiters.toLocaleString()} L vs ${first.orderedLiters.toLocaleString()} L ordered (-${deficit.toLocaleString()} L deficit). Auto-withheld ₹${withheld} from vendor payout.`,
        'OUTBOUND'
      );
    } else {
      finalBuildings = buildings.map((b) => ({ ...b, flowLpm: 0 }));
      finalState = 'VERIFIED';
      setBuildings(finalBuildings);
      setPoolState(finalState);
      addLog(
        'AuditLambda',
        `✅ Unload verified via ESP32 flow sensor! ${totalDel.toLocaleString()} L delivered (100% match). Cluster saved ₹${saved.toLocaleString()} vs solo surge tankers. Itemized receipts dispatched.`,
        'OUTBOUND'
      );
    }

    if (!invoiceSentRef.current) {
      invoiceSentRef.current = true;
      generateAndSendInvoicePdf({
        cluster: activeCluster,
        buildings: finalBuildings,
        poolState: finalState,
        tankerPlate,
      }).then((ok) => {
        if (ok) {
          setWaLogs((logs) => [
            {
              id: `w-pdf-${Date.now()}`,
              time: nowTime(),
              sender: 'AuditLambda (PDF)',
              message: `📄 Split-Invoice & ESP32 Audit PDF automatically uploaded to Telegram (${activeCluster.code}).`,
              direction: 'OUTBOUND',
            },
            ...logs,
          ]);
        }
      });
    }
  }, [buildings, poolState, fraudMode, shortStop, addLog, activeCluster, tankerPlate]);

  // 2d. Notify Telegram automatically once all societies in the active cluster have replied
  useEffect(() => {
    if (poolState !== 'POLLING' || bookingPromptSentRef.current) return;
    const allResponded = buildings.every((b) => b.optInStatus !== 'PENDING');
    if (!allResponded) return;

    bookingPromptSentRef.current = true;
    const optedList = buildings.filter((b) => b.optInStatus === 'OPTED_IN' && b.orderedLiters > 0);
    const totalLiters = optedList.reduce((sum, b) => sum + b.orderedLiters, 0);

    if (totalLiters > 0) {
      const summary = optedList.map((b) => `• ${b.name}: ${b.orderedLiters.toLocaleString()} L`).join('\n');
      addLog(
        'JalMitra Bot',
        `📊 *All ${buildings.length} societies have responded!*\n${summary}\n\n*Total Pooled Volume:* ${totalLiters.toLocaleString()} L\nCluster Lead: Reply *"BOOK"* to dispatch tanker ${TANKER}.`,
        'OUTBOUND'
      );
    } else {
      addLog(
        'JalMitra Bot',
        'ℹ️ All societies declined the tanker pool. No bulk tanker booking required.',
        'OUTBOUND'
      );
    }
  }, [buildings, poolState, addLog]);

  // ---------- Demo & Telegram triggers ----------

  // Button 1: read the Wokwi number (B4 live). Below the threshold = water cut, otherwise normal supply.
  const handleTriggerCron = useCallback(async () => {
    clearScheduled();
    takeLocalControl();
    localLock.current = false;
    bookingPromptSentRef.current = false;
    invoiceSentRef.current = false;
    const cluster = activeClusterRef.current;
    const myCheck = checkId.current;
    setFraudMode(false);
    setPollSecondsLeft(0);
    setTankerPlate('—');
    setPoolState('IDLE');
    setBuildings(makeBaseBuildings(cluster));

    if (cluster.isLiveLambda) {
      setSyncStatus('Reading municipal inlet sensor...');
      const reading = await readSensor();
      if (myCheck !== checkId.current) return; // Reset or another button was pressed meanwhile

      if (reading !== null) {
        liveFlowRef.current = reading;
        setLiveSensorFlow(reading);
        setTelemetrySource('LIVE_SENSOR');
        addLog('IoT Sensor (ESP32)', `📡 Municipal inlet reading: ${reading} L/min`, 'OUTBOUND');
      }

      // Normal supply: no tanker needed
      if (reading !== null && reading >= CUT_THRESHOLD_LPM) {
        setBuildings(makeNormalBuildings(cluster));
        setPoolState('MUNICIPAL_ACTIVE');
        setSyncStatus(`Connected • 200 OK (municipal inlet ${reading} L/min)`);
        addLog(
          'JalMitra Bot',
          `✅ Municipal supply is flowing normally (${reading} L/min). No tanker pool needed.`,
          'OUTBOUND'
        );
        return;
      }
      callBackend('/demo/trigger-cron');
    } else {
      setSyncStatus(`Simulated Cluster (${cluster.code}) • Poll Open`);
    }

    // Supply cut: start the bot and the poll (waits for real Telegram replies)
    setPoolState('POLLING');
    setPollSecondsLeft(300);
    const exampleSociety = cluster.societies[0]?.id ?? 'OAKWOOD';
    const declineSociety = cluster.societies.find((s) => s.orderLiters === 0)?.id ?? cluster.societies[1]?.id ?? 'SUNSHINE';
    addLog(
      'JalMitra Bot',
      `🚨 *Municipal supply cut detected in ${cluster.code}!*\nReply in this chat to join the bulk tanker pool:\n• \`YES <liters>\` (or \`${exampleSociety} YES 10000\`)\n• \`NO\` (or \`${declineSociety} NO\`)`,
      'OUTBOUND'
    );
  }, [addLog, callBackend, clearScheduled, takeLocalControl]);

  const handleForceCutoff = useCallback((triggeredFromTelegram = false) => {
    if (poolStateRef.current === 'MUNICIPAL_ACTIVE') return;
    const cluster = activeClusterRef.current;
    callBackend('/demo/force-cutoff');
    clearScheduled();
    takeLocalControl();
    localLock.current = false;
    phaseRef.current = 'EN_ROUTE'; // from here, Wokwi flow starts the unload
    setFraudMode(false);
    setPollSecondsLeft(0);
    setPoolState('EN_ROUTE');
    setTankerPlate(TANKER);

    const currentBuildings = buildingsRef.current;
    const hasRealOptIns = triggeredFromTelegram && currentBuildings.some((b) => b.optInStatus === 'OPTED_IN');

    let updated: Building[];
    if (hasRealOptIns) {
      updated = currentBuildings.map((b) =>
        b.optInStatus === 'OPTED_IN' && b.orderedLiters > 0
          ? { ...b, pipelineStatus: 'TANKER_EN_ROUTE' as const }
          : { ...b, optInStatus: 'DECLINED' as const, orderedLiters: 0, pipelineStatus: 'CUT' as const }
      );
    } else {
      const templateById = new Map(cluster.societies.map((s) => [s.id, s]));
      updated = makeBaseBuildings(cluster).map((b) => {
        const tpl = templateById.get(b.id);
        const order = tpl?.orderLiters ?? 0;
        return order === 0
          ? { ...b, optInStatus: 'DECLINED' as const, pipelineStatus: 'CUT' as const }
          : {
              ...b,
              optInStatus: 'OPTED_IN' as const,
              orderedLiters: order,
              pipelineStatus: 'TANKER_EN_ROUTE' as const,
            };
      });

      const remainingCut = cluster.societies.filter((s) => s.orderLiters > 0).slice(2);
      remainingCut.forEach((s) => {
        addLog(s.name, `YES ${s.orderLiters}`, 'INBOUND');
      });
    }

    setBuildings(updated);

    const lead = cluster.societies.find((s) => s.isClusterLead) ?? cluster.societies[0];
    const clusterTotalOrder = updated.reduce((sum, b) => sum + b.orderedLiters, 0);
    addLog(
      `${lead.name} (Cluster Lead)`,
      `BOOKED ${TANKER} • ${clusterTotalOrder.toLocaleString()} L Jumbo Tanker @ ₹950/10kL bulk rate (ETA 14 mins)`,
      'INBOUND'
    );
    addLog(
      'JalMitra Bot',
      `🚛 *Tanker Dispatched!* Vehicle \`${TANKER}\` (${clusterTotalOrder.toLocaleString()} L) is en route to ${cluster.code}. Start ESP32 flow or reply *"UNLOAD"* to begin metered delivery.`,
      'OUTBOUND'
    );
  }, [addLog, callBackend, clearScheduled, takeLocalControl]);

  // Button 3: Wokwi-driven (falls back to scripted) on B4; simulated flow on A2/C1.
  // Button 3b: scripted fraud, Wokwi ignored.
  const handleSimulateUnload = useCallback((simulateShortDelivery = false, preserveCurrentOrders = false) => {
    if (poolStateRef.current === 'MUNICIPAL_ACTIVE') return;
    const cluster = activeClusterRef.current;
    callBackend('/demo/simulate-unload');
    clearScheduled();
    takeLocalControl();
    invoiceSentRef.current = false;
    phaseRef.current = 'UNLOAD';
    if (simulateShortDelivery || !cluster.isLiveLambda) {
      localLock.current = simulateShortDelivery;
      unloadSource.current = 'LOCAL';
    } else {
      localLock.current = false;
      unloadSource.current = 'WAIT';
    }
    setFraudMode(simulateShortDelivery);
    setPollSecondsLeft(0);
    setTankerPlate(TANKER);
    setPoolState('UNLOADING');

    const currentBuildings = buildingsRef.current;
    const hasOrders =
      preserveCurrentOrders && currentBuildings.some((b) => b.optInStatus === 'OPTED_IN' && b.orderedLiters > 0);

    if (hasOrders) {
      setBuildings(
        currentBuildings.map((b) =>
          b.optInStatus === 'OPTED_IN' && b.orderedLiters > 0
            ? { ...b, pipelineStatus: 'TANKER_EN_ROUTE' as const }
            : { ...b, pipelineStatus: 'CUT' as const }
        )
      );
    } else {
      const templateById = new Map(cluster.societies.map((s) => [s.id, s]));
      setBuildings(
        makeBaseBuildings(cluster).map((b) => {
          const tpl = templateById.get(b.id);
          const order = tpl?.orderLiters ?? 0;
          return order === 0
            ? { ...b, optInStatus: 'DECLINED' as const, pipelineStatus: 'CUT' as const }
            : {
                ...b,
                optInStatus: 'OPTED_IN' as const,
                orderedLiters: order,
                pipelineStatus: 'TANKER_EN_ROUTE' as const,
              };
        })
      );
    }

    addLog(
      'IoT Sensor (ESP32)',
      `📡 Tanker ${TANKER} manifold connected. Streaming live YF-DN40 flow pulses into ${cluster.code} sumps...`,
      'OUTBOUND'
    );
  }, [addLog, callBackend, clearScheduled, takeLocalControl]);

  const resetToIdle = useCallback(() => {
    const cluster = activeClusterRef.current;
    clearScheduled();
    takeLocalControl();
    localLock.current = false;
    bookingPromptSentRef.current = false;
    invoiceSentRef.current = false;
    setFraudMode(false);
    setPoolState('IDLE');
    setPollSecondsLeft(0);
    setTankerPlate('—');
    setSyncStatus(
      cluster.isLiveLambda ? 'Ready' : `Simulated Cluster (${cluster.code})`
    );
    setBuildings(makeBaseBuildings(cluster));
    setWaLogs(makeInitialLogs(cluster));
  }, [clearScheduled, takeLocalControl]);

  // ---------- Incoming Telegram Reply Handler ----------
  const handleTelegramReply = useCallback(
    (senderName: string, rawText: string) => {
      const clean = rawText.trim().toUpperCase();
      const cluster = activeClusterRef.current;

      // 1. Handle STATUS command anytime
      if (clean === 'STATUS' || clean === '/STATUS') {
        const list = buildingsRef.current
          .map(
            (b) =>
              `• ${b.name}: ${b.optInStatus}${b.orderedLiters > 0 ? ` (${b.orderedLiters.toLocaleString()} L)` : ''} — Sump ${b.sumpPercent}%`
          )
          .join('\n');
        addLog('JalMitra Bot', `📋 *${cluster.code} Status (${poolStateRef.current}):*\n${list}`, 'OUTBOUND');
        return;
      }

      // 2. Handle START / CUT command
      if (clean === 'CUT' || clean === '/START') {
        addLog(`${senderName} (Telegram)`, rawText.trim(), 'INBOUND');
        handleTriggerCron();
        return;
      }

      // 3. Handle BOOK / DISPATCH command
      if (clean.startsWith('BOOK') || clean.startsWith('DISPATCH')) {
        addLog(`${senderName} (Telegram)`, rawText.trim(), 'INBOUND');
        handleForceCutoff(true);
        return;
      }

      // 4. Handle UNLOAD command
      if (clean === 'UNLOAD' || clean === '/UNLOAD') {
        addLog(`${senderName} (Telegram)`, rawText.trim(), 'INBOUND');
        handleSimulateUnload(false, true);
        return;
      }

      // 5. Handle YES <liters> or NO replies (matches any society ID or name in the active cluster)
      const currentList = buildingsRef.current;
      const matchedBuilding = currentList.find(
        (b) =>
          clean.includes(b.id.toUpperCase()) ||
          clean.includes(b.name.toUpperCase().split(' ')[0])
      );
      const yesMatch = clean.match(/\bYES\b(?:\s*(\d+))?/);
      const noMatch = clean.match(/\bNO\b/);

      if (yesMatch || noMatch) {
        if (poolStateRef.current === 'IDLE') {
          setPoolState('POLLING');
          setPollSecondsLeft(300);
        }

        const target = matchedBuilding ?? currentList.find((b) => b.optInStatus === 'PENDING');

        if (!target) {
          addLog(
            'JalMitra Bot',
            `⚠️ All ${currentList.length} societies have already responded. Reply *"BOOK"* to dispatch tanker ${TANKER}.`,
            'OUTBOUND'
          );
          return;
        }

        if (yesMatch) {
          const tpl = cluster.societies.find((s) => s.id === target.id);
          const parsedLiters = yesMatch[1] ? parseInt(yesMatch[1], 10) : 0;
          const liters = parsedLiters > 0 ? parsedLiters : tpl?.orderLiters || 8000;

          addLog(`${target.name} (${senderName})`, `YES ${liters}`, 'INBOUND');

          setBuildings((prev) =>
            prev.map((b) =>
              b.id === target.id ? { ...b, optInStatus: 'OPTED_IN', orderedLiters: liters } : b
            )
          );

          const remaining = currentList.filter((b) => b.id !== target.id && b.optInStatus === 'PENDING');
          if (remaining.length > 0) {
            const nextNames = remaining.map((b) => b.name).join(', ');
            addLog(
              'JalMitra Bot',
              `✅ *${target.name}* opted in for *${liters.toLocaleString()} L*.\nWaiting on: ${nextNames} (or reply *"BOOK"* to close pool early).`,
              'OUTBOUND'
            );
          }
        } else if (noMatch) {
          addLog(`${target.name} (${senderName})`, 'NO', 'INBOUND');

          setBuildings((prev) =>
            prev.map((b) =>
              b.id === target.id ? { ...b, optInStatus: 'DECLINED', orderedLiters: 0 } : b
            )
          );

          const remaining = currentList.filter((b) => b.id !== target.id && b.optInStatus === 'PENDING');
          if (remaining.length > 0) {
            const nextNames = remaining.map((b) => b.name).join(', ');
            addLog(
              'JalMitra Bot',
              `❌ *${target.name}* opted out.\nWaiting on: ${nextNames}.`,
              'OUTBOUND'
            );
          }
        }
        return;
      }

      // 6. Unrecognized message fallback during POLLING
      if (poolStateRef.current === 'POLLING') {
        const sampleId = currentList[0]?.id ?? 'OAKWOOD';
        addLog(`${senderName} (Telegram)`, rawText.trim(), 'INBOUND');
        addLog(
          'JalMitra Bot',
          `❓ Unrecognized reply from ${senderName}. Please reply with:\n• \`YES 10000\` or \`${sampleId} YES 10000\`\n• \`NO\` or \`${sampleId} NO\`\n• \`BOOK\` to dispatch tanker`,
          'OUTBOUND'
        );
      }
    },
    [addLog, handleForceCutoff, handleSimulateUnload, handleTriggerCron]
  );

  // 3. Poll Telegram getUpdates every 2.5s for incoming group replies
  useEffect(() => {
    let cancelled = false;
    let inFlight = false;

    const pollTelegram = async () => {
      if (inFlight || cancelled) return;
      inFlight = true;
      try {
        const offsetParam = lastUpdateId.current > 0 ? `?offset=${lastUpdateId.current + 1}` : '';
        const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates${offsetParam}`);
        if (!res.ok) return;
        const data = await res.json();
        if (!data.ok || !Array.isArray(data.result) || cancelled) return;

        for (const update of data.result) {
          if (update.update_id <= lastUpdateId.current) continue;
          lastUpdateId.current = update.update_id;

          const msg = update.message;
          if (!msg || typeof msg.text !== 'string') continue;

          // Only process human messages from the target Telegram group sent after dashboard loaded
          if (String(msg.chat?.id) !== TELEGRAM_CHAT_ID) continue;
          if (msg.from?.is_bot) continue;
          if (msg.date < bootTimestampSec.current) continue;

          const senderName = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ') || 'Society Member';
          handleTelegramReply(senderName, msg.text);
        }
      } catch (err) {
        console.error('Telegram getUpdates error:', err);
      } finally {
        inFlight = false;
      }
    };

    const interval = setInterval(pollTelegram, 2500);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [handleTelegramReply]);

  // ---------- Derived values ----------
  const totalOrdered = buildings.reduce((sum, b) => sum + b.orderedLiters, 0);
  const totalDelivered = buildings.reduce((sum, b) => sum + b.deliveredLiters, 0);
  const totalFlow = Math.round(buildings.reduce((sum, b) => sum + b.flowLpm, 0) * 10) / 10;
  const showRawWokwiFlow =
    totalFlow === 0 &&
    activeCluster.isLiveLambda &&
    apiMode === 'LIVE' &&
    !fraudMode &&
    telemetrySource === 'LIVE_SENSOR' &&
    liveSensorFlow !== null;
  const displayedFlow = showRawWokwiFlow ? liveSensorFlow : totalFlow;
  const poolSavingsInr = totalOrdered > 0 ? Math.round((totalOrdered / 1000) * SAVINGS_PER_KL) : 0;
  const noCut = poolState === 'MUNICIPAL_ACTIVE';

  const btn = (active: boolean, color: string, disabled = false): React.CSSProperties => ({
    padding: '9px 13px',
    borderRadius: '8px',
    border: 'none',
    cursor: disabled ? 'not-allowed' : 'pointer',
    fontWeight: 600,
    fontSize: '0.82rem',
    background: active ? color : '#1e293b',
    color: '#fff',
    opacity: disabled ? 0.35 : 1,
  });

  return (
    <div style={{ minHeight: '100vh', background: '#0b1120', color: '#f8fafc', fontFamily: 'system-ui, sans-serif', padding: '18px' }}>
      <div className={invoiceModalOpen ? 'no-print' : undefined}>
        {/* Top Command & Demo Control Bar */}
        <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #1e293b', paddingBottom: '14px', marginBottom: '18px', flexWrap: 'wrap', gap: '12px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <h1 style={{ margin: 0, fontSize: '1.5rem' }}>💧 JalMitra Command Center</h1>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                <span className="sr-only" style={{ position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
                  Select Pune Cluster
                </span>
                <select
                  aria-label="Select Pune Cluster"
                  value={activeClusterId}
                  onChange={(e) => handleClusterSwitch(e.target.value as ClusterId)}
                  style={{
                    background: '#1e293b',
                    color: '#38bdf8',
                    border: '1px solid #334155',
                    padding: '5px 10px',
                    borderRadius: '999px',
                    fontSize: '0.8rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  {CLUSTER_LIST.map((c) => (
                    <option key={c.id} value={c.id} style={{ background: '#0f172a', color: '#f8fafc' }}>
                      {c.dropdownLabel}
                    </option>
                  ))}
                </select>
              </label>
              <span
                style={{
                  background: activeCluster.isLiveLambda ? '#064e3b' : '#1e293b',
                  color: activeCluster.isLiveLambda ? '#34d399' : '#cbd5e1',
                  border: `1px solid ${activeCluster.isLiveLambda ? '#059669' : '#334155'}`,
                  padding: '4px 9px',
                  borderRadius: '999px',
                  fontSize: '0.74rem',
                  fontWeight: 700,
                }}
              >
                {activeCluster.isLiveLambda ? 'LIVE AWS / WOKWI' : 'SIMULATED CLUSTER'}
              </span>
              <span
                style={{
                  background: poolState === 'DISPUTED' ? '#7f1d1d' : '#312e81',
                  color: poolState === 'DISPUTED' ? '#fca5a5' : '#c7d2fe',
                  padding: '4px 10px',
                  borderRadius: '999px',
                  fontSize: '0.8rem',
                  fontWeight: 700,
                }}
              >
                STATE: {poolState}
              </span>
            </div>
            <p style={{ margin: '4px 0 0', color: '#94a3b8', fontSize: '0.85rem' }}>
              Automated Tanker Pooling, Telegram/WhatsApp Coordination &amp; IoT Flow Audit
            </p>
          </div>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <button type="button" onClick={handleTriggerCron} style={btn(poolState === 'POLLING', '#ef4444')}>
              1. Simulate Municipal Cut
            </button>
            <button
              type="button"
              onClick={() => handleForceCutoff(false)}
              disabled={noCut}
              style={btn(poolState === 'EN_ROUTE', '#2563eb', noCut)}
            >
              2. Fast-Forward Poll Cutoff
            </button>
            <button
              type="button"
              onClick={() => handleSimulateUnload(false, true)}
              disabled={noCut}
              style={btn((poolState === 'UNLOADING' && !fraudMode) || poolState === 'VERIFIED', '#10b981', noCut)}
            >
              3. Simulate Tanker Unload
            </button>
            <button
              type="button"
              onClick={() => handleSimulateUnload(true, false)}
              disabled={noCut}
              style={btn(poolState === 'DISPUTED' || (poolState === 'UNLOADING' && fraudMode), '#dc2626', noCut)}
            >
              3b. Short-Delivery Fraud
            </button>
            <button
              type="button"
              onClick={() => { vendorCut.current = true; }}
              disabled={noCut}
              style={btn(poolState === 'DISPUTED', '#dc2626', noCut)}
            >
              ⚠ Vendor Disconnects Early
            </button>
            <button
              type="button"
              onClick={resetToIdle}
              style={{ padding: '9px 11px', borderRadius: '8px', border: '1px solid #334155', cursor: 'pointer', fontSize: '0.8rem', background: 'transparent', color: '#94a3b8' }}
            >
              Reset
            </button>
          </div>
        </header>

        {/* Backend Sync Bar */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: '#111827', border: '1px solid #1f2937', borderRadius: '8px', padding: '8px 14px', marginBottom: '18px', flexWrap: 'wrap', gap: '10px', fontSize: '0.8rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <span style={{ color: '#94a3b8' }}>Data Source:</span>
            <button
              type="button"
              onClick={() => setApiMode(apiMode === 'DEMO' ? 'LIVE' : 'DEMO')}
              style={{ background: apiMode === 'DEMO' ? '#065f46' : '#1d4ed8', color: '#fff', border: 'none', borderRadius: '6px', padding: '4px 10px', fontWeight: 600, cursor: 'pointer' }}
            >
              {apiMode === 'DEMO' ? 'Local Simulator (Active)' : 'Live API (Active)'}
            </button>
            {apiMode === 'LIVE' && (
              <>
                <input
                  type="text"
                  placeholder="Paste Lambda Function URL..."
                  value={liveEndpoint}
                  onChange={(e) => setLiveEndpoint(e.target.value)}
                  style={{ background: '#1e293b', border: '1px solid #334155', color: '#fff', borderRadius: '6px', padding: '4px 10px', width: '320px' }}
                />
                <span style={{ color: syncStatus.includes('200 OK') || syncStatus.includes('Live ESP32') ? '#34d399' : syncStatus.includes('CORS') || syncStatus.includes('HTTP') || syncStatus.includes('error') ? '#f87171' : '#94a3b8', fontWeight: 600 }}>
                  {syncStatus}
                </span>
                <span
                  style={{
                    background: activeCluster.isLiveLambda && telemetrySource === 'LIVE_SENSOR' ? '#064e3b' : '#451a03',
                    color: activeCluster.isLiveLambda && telemetrySource === 'LIVE_SENSOR' ? '#34d399' : '#fbbf24',
                    border: `1px solid ${activeCluster.isLiveLambda && telemetrySource === 'LIVE_SENSOR' ? '#059669' : '#b45309'}`,
                    padding: '3px 9px', borderRadius: '999px', fontSize: '0.74rem', fontWeight: 700,
                  }}
                >
                  {activeCluster.isLiveLambda && telemetrySource === 'LIVE_SENSOR'
                    ? '🟢 TELEMETRY: LIVE ESP32 / AWS'
                    : activeCluster.isLiveLambda
                    ? '🟡 TELEMETRY: DEMO FALLBACK'
                    : `🟡 SIMULATED: ${activeCluster.code}`}
                </span>
              </>
            )}
          </div>
          <div style={{ color: '#94a3b8' }}>
            Assigned Tanker: <strong style={{ color: '#38bdf8' }}>{tankerPlate}</strong> • Pooled Volume:{' '}
            <strong style={{ color: '#10b981' }}>{totalOrdered.toLocaleString()} L</strong>
          </div>
        </div>

        {/* Live ESP32 Flow Telemetry Strip */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: '#0f172a', border: '1px solid #1e293b', borderRadius: '8px', padding: '10px 14px', marginBottom: '18px', fontSize: '0.82rem', flexWrap: 'wrap', gap: '10px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span style={{ width: '9px', height: '9px', borderRadius: '50%', background: poolState === 'UNLOADING' || showRawWokwiFlow ? '#10b981' : '#38bdf8', display: 'inline-block' }} />
            <strong>ESP32 Live Flow Sensor (YF-DN40):</strong>
            <span style={{ color: '#38bdf8', fontWeight: 700 }}>
              {displayedFlow} L/min{showRawWokwiFlow ? ' (Wokwi Inlet)' : ''}
            </span>
          </div>
          <div style={{ color: '#94a3b8' }}>
            Telemetry Source:{' '}
            <strong style={{ color: '#e2e8f0' }}>
              {activeCluster.isLiveLambda
                ? 'Wokwi Virtual ESP32 → AWS Lambda'
                : `${activeCluster.dropdownLabel} Local Simulator`}
            </strong>{' '}
            • Total Metered: <strong style={{ color: '#10b981' }}>{totalDelivered.toLocaleString()} L</strong>
          </div>
        </div>

        {/* Main 2-Column Workspace */}
        <section style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(380px, 1fr))', gap: '18px', marginBottom: '18px' }}>
          {/* Left: Interactive Multi-Cluster Topology & Society Grid */}
          <ClusterMap
            cluster={activeCluster}
            buildings={buildings}
            poolState={poolState}
            tankerPlate={tankerPlate}
          />

          {/* Right: Telegram / WhatsApp tracker */}
          <div style={{ background: '#111827', border: '1px solid #1f2937', borderRadius: '12px', padding: '16px', display: 'flex', flexDirection: 'column' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <h2 style={{ margin: 0, fontSize: '1.05rem' }}>💬 Live Telegram Pool Tracker</h2>
              {poolState === 'POLLING' && (
                <span style={{ background: '#7f1d1d', color: '#fca5a5', padding: '3px 9px', borderRadius: '999px', fontSize: '0.78rem', fontWeight: 700 }}>
                  ⏱ Cutoff in {Math.floor(pollSecondsLeft / 60)}:{String(pollSecondsLeft % 60).padStart(2, '0')}
                </span>
              )}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(115px, 1fr))', gap: '8px', marginBottom: '12px' }}>
              {buildings.map((b) => {
                const icon = b.optInStatus === 'OPTED_IN' ? '✅' : b.optInStatus === 'DECLINED' ? '❌' : '⏳';
                const liters = b.optInStatus === 'OPTED_IN' && b.orderedLiters > 0 ? ` (${b.orderedLiters.toLocaleString()} L)` : '';
                return (
                  <div key={b.id} style={{ background: '#1e293b', padding: '8px', borderRadius: '8px', textAlign: 'center', fontSize: '0.75rem' }}>
                    <div style={{ fontWeight: 700 }}>{b.id}</div>
                    <div style={{ margin: '3px 0' }}>{icon} {b.optInStatus}{liters}</div>
                  </div>
                );
              })}
            </div>

            <div style={{ background: '#0b1120', borderRadius: '8px', padding: '10px', flex: 1, maxHeight: '340px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {waLogs.map((log) => {
                const isFraud = log.sender.includes('FRAUD');
                return (
                  <div
                    key={log.id}
                    style={{
                      background: isFraud ? '#450a0a' : log.direction === 'INBOUND' ? '#1e293b' : '#0f2942',
                      borderLeft: `3px solid ${isFraud ? '#ef4444' : log.direction === 'INBOUND' ? '#10b981' : '#38bdf8'}`,
                      padding: '8px 10px', borderRadius: '6px', fontSize: '0.8rem',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.72rem', color: '#94a3b8', marginBottom: '2px' }}>
                      <strong>{log.sender}</strong>
                      <span>{log.time}</span>
                    </div>
                    <div style={{ whiteSpace: 'pre-line' }}>{log.message}</div>
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        {/* Bottom: Audit & Savings Ledger */}
        <section style={{ background: '#111827', border: '1px solid #1f2937', borderRadius: '12px', padding: '16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexWrap: 'wrap', gap: '10px' }}>
            <h2 style={{ margin: 0, fontSize: '1.05rem' }}>📊 IoT Audit &amp; Bulk Pooling Savings Ledger</h2>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <div style={{ fontSize: '0.85rem', color: '#10b981', fontWeight: 700 }}>
                Cluster Bulk Savings: ₹{poolSavingsInr.toLocaleString()} • Delivered: {totalDelivered.toLocaleString()} / {totalOrdered.toLocaleString()} L
              </div>
              <button
                type="button"
                onClick={() => {
                  setInvoiceTimestamp(
                    new Date().toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
                  );
                  setInvoiceModalOpen(true);
                }}
                style={{
                  background: '#1d4ed8',
                  color: '#ffffff',
                  border: '1px solid #3b82f6',
                  borderRadius: '8px',
                  padding: '7px 13px',
                  fontSize: '0.82rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                🧾 Export Split Invoice / Audit
              </button>
            </div>
          </div>

          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem', textAlign: 'left' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid #1e293b', color: '#94a3b8' }}>
                  <th style={{ padding: '10px' }}>Society</th>
                  <th style={{ padding: '10px' }}>Pool Role</th>
                  <th style={{ padding: '10px' }}>Ordered (Telegram)</th>
                  <th style={{ padding: '10px' }}>Sensor-Measured (ESP32)</th>
                  <th style={{ padding: '10px' }}>Audit Variance</th>
                  <th style={{ padding: '10px' }}>Est. Savings vs Solo Tanker</th>
                </tr>
              </thead>
              <tbody>
                {buildings.map((b) => {
                  const variance = b.deliveredLiters - b.orderedLiters;
                  const saving = b.orderedLiters > 0 ? Math.round((b.orderedLiters / 1000) * SAVINGS_PER_KL) : 0;
                  const isShort = poolState === 'DISPUTED' && variance < 0;
                  const withheld = isShort ? Math.round((-variance / 1000) * SAVINGS_PER_KL) : 0;

                  return (
                    <tr key={b.id} style={{ borderBottom: '1px solid #1e293b' }}>
                      <td style={{ padding: '10px', fontWeight: 600 }}>{b.name}</td>
                      <td style={{ padding: '10px', color: b.isClusterLead ? '#facc15' : '#94a3b8' }}>
                        {b.isClusterLead ? '★ Cluster Lead' : 'Member'}
                      </td>
                      <td style={{ padding: '10px' }}>{b.orderedLiters.toLocaleString()} L</td>
                      <td style={{ padding: '10px', color: isShort ? '#f87171' : '#38bdf8', fontWeight: 600 }}>
                        {b.deliveredLiters.toLocaleString()} L
                      </td>
                      <td
                        style={{
                          padding: '10px',
                          fontWeight: isShort ? 700 : 400,
                          color: b.orderedLiters === 0 ? '#64748b' : variance === 0 ? '#10b981' : isShort ? '#ef4444' : '#f59e0b',
                        }}
                      >
                        {b.orderedLiters === 0
                          ? '—'
                          : variance === 0
                          ? '0 L (100% Verified)'
                          : isShort
                          ? `${variance.toLocaleString()} L (SHORT-DELIVERY ALERT)`
                          : `${variance.toLocaleString()} L (In Progress)`}
                      </td>
                      <td style={{ padding: '10px', color: '#10b981', fontWeight: 600 }}>
                        ₹{saving.toLocaleString()}
                        {isShort && <span style={{ color: '#f87171' }}> (₹{withheld} Payout Withheld)</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      <SplitInvoiceModal
        isOpen={invoiceModalOpen}
        onClose={() => setInvoiceModalOpen(false)}
        cluster={activeCluster}
        buildings={buildings}
        poolState={poolState}
        tankerPlate={tankerPlate}
        generatedAt={invoiceTimestamp}
      />
    </div>
  );
}