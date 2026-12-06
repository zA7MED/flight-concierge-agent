import express, { Request, Response } from 'express';
import path from 'path';

const app = express();
app.use(express.json());

// أنواع البيانات (Data Models)
interface FlightDisruptionEvent {
  flightNumber: string;
  route: string;
  status: 'DELAYED' | 'CANCELLED';
  delayMinutes: number;
  passengerName: string;
}

interface RecoveryOption {
  id: string;
  airline: string;
  flightNumber: string;
  departure: string;
  arrival: string;
  baseFare: number;
  baggageIncluded: string;
  conciergeFee: number; // $0 في حالة التعويض عن إلغاء/تأخير، أو $5 العادي
  trueCost: number;
  tag: string;
}

// محرك Agent 3: مراقبة المشاكل واقتراح البدائل تلقائيًا
async function runDisruptionAgent(event: FlightDisruptionEvent) {
  const startTime = Date.now();
  const logs: string[] = [];

  logs.push(`[0ms] 🚨 Webhook Received: Flight ${event.flightNumber} (${event.route}) is ${event.status}.`);

  // 1. تقييم خطورة المشكلة (Severity Check)
  const isCritical = event.status === 'CANCELLED' || event.delayMinutes >= 120;
  if (!isCritical) {
    logs.push(`[${Date.now() - startTime}ms] ℹ️ Delay is under 120 mins (${event.delayMinutes}m). Monitoring only.`);
    return { actionRequired: false, logs, options: [], latencyMs: Date.now() - startTime };
  }

  logs.push(`[${Date.now() - startTime}ms] ⚡ Critical disruption detected! Triggering autonomous recovery for ${event.passengerName}...`);

  // محاكاة وقت الاتصال بـ Duffel API للبحث عن بدائل (حوالي 600ms)
  await new Promise((resolve) => setTimeout(resolve, 600));

  logs.push(`[${Date.now() - startTime}ms] 🔍 Queried Duffel API: Found 3 immediate rebooking alternatives.`);

  // 2. حساب الـ True-Cost وتجهيز البدائل
  const options: RecoveryOption[] = [
    {
      id: 'opt_1',
      airline: 'Emirates',
      flightNumber: 'EK 928',
      departure: '11:30 AM CAI',
      arrival: '03:00 PM DXB',
      baseFare: 0, // Rebooking مجاني على نفس الشركة
      baggageIncluded: '23kg Bag Included',
      conciergeFee: 0,
      trueCost: 0,
      tag: 'Recommended • Fastest & Free'
    },
    {
      id: 'opt_2',
      airline: 'EgyptAir',
      flightNumber: 'MS 912',
      departure: '12:15 PM CAI',
      arrival: '03:45 PM DXB',
      baseFare: 260,
      baggageIncluded: '23kg Bag Included',
      conciergeFee: 5,
      trueCost: 265,
      tag: 'Direct • High Availability'
    },
    {
      id: 'opt_3',
      airline: 'Etihad',
      flightNumber: 'EY 654',
      departure: '01:00 PM CAI',
      arrival: '04:30 PM DXB',
      baseFare: 275,
      baggageIncluded: '23kg Bag Included',
      conciergeFee: 5,
      trueCost: 280,
      tag: 'Backup Option'
    }
  ];

  const totalLatency = Date.now() - startTime;
  logs.push(`[${totalLatency}ms] ✅ Recovery plan ready (<10s P95 SLA passed). Pushing notification to user.`);

  return {
    actionRequired: true,
    logs,
    options,
    latencyMs: totalLatency
  };
}

// Endpoint لعرض صفحة الـ Simulator
app.get('/', (_req: Request, res: Response) => {
  res.sendFile(path.join(__dirname, 'simulator.html'));
});

// Endpoint لاستقبال محاكاة التأخير أو الإلغاء
app.post('/api/trigger-disruption', async (req: Request, res: Response) => {
  const event: FlightDisruptionEvent = req.body;
  const result = await runDisruptionAgent(event);
  res.json(result);
});

const PORT = 3000;
app.listen(PORT, () => {
  console.log(`🚀 Agent 3 Disruption Server running at http://localhost:${PORT}`);
});