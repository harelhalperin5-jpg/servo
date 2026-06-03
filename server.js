require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const Anthropic = require('@anthropic-ai/sdk');
const QRCode = require('qrcode');
const { v4: uuidv4 } = require('uuid');

const app = express();
const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

// Ensure data directory exists
const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

// Simple JSON-file storage (no native deps)
const DB_PATH = path.join(dataDir, 'orders.json');
let ordersStore = [];
try {
  if (fs.existsSync(DB_PATH)) ordersStore = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
} catch (e) { ordersStore = []; }

function saveDB() {
  fs.writeFileSync(DB_PATH, JSON.stringify(ordersStore, null, 2));
}

const db = {
  insertOrder(order) {
    ordersStore.unshift(order);
    saveDB();
  },
  allOrders({ status, date } = {}) {
    let res = [...ordersStore];
    if (status) res = res.filter(o => o.status === status);
    if (date) res = res.filter(o => (o.created_at || '').startsWith(date));
    return res.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  },
  findOrder(id) { return ordersStore.find(o => o.id === id); },
  updateStatus(id, status) {
    const o = ordersStore.find(o => o.id === id);
    if (o) { o.status = status; saveDB(); }
    return o;
  },
  todayStats() {
    const today = new Date().toISOString().split('T')[0];
    const todays = ordersStore.filter(o => (o.created_at || '').startsWith(today));
    return {
      today_orders: todays.length,
      today_revenue: todays.reduce((s, o) => s + (o.total || 0), 0),
      pending: ordersStore.filter(o => o.status === 'new').length,
      preparing: ordersStore.filter(o => o.status === 'preparing').length,
    };
  }
};

// Anthropic client (only if key is set)
const anthropic = process.env.ANTHROPIC_API_KEY
  ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  : null;

// SSE clients for real-time kitchen/admin updates
const sseClients = new Set();

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ── Customer menu page ──────────────────────────────────────────────────────
app.get('/table/:tableId', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'menu.html'));
});

// ── Claude AI proxy ─────────────────────────────────────────────────────────
app.post('/api/chat', async (req, res) => {
  const { messages, tableNumber } = req.body;

  if (!anthropic) {
    return res.json({
      reply: 'שלום! אני לוקה 👨‍🍳 רגע לא מחובר, אבל התפריט לפניך — לחץ + ליד כל מנה שבא לך. כשתהיה מוכן לשלוח הזמנה, לחץ על "שלח הזמנה" למטה.',
      added: [],
      rawReply: ''
    });
  }

  try {
    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 1024,
      system: LUCA_SYSTEM_PROMPT,
      messages
    });

    const rawReply = response.content[0].text;

    // Parse [[ADD: name|price]] actions
    const addRegex = /\[\[ADD:\s*(.+?)\|(\d+(?:\.\d+)?)\]\]/g;
    const added = [];
    let m;
    while ((m = addRegex.exec(rawReply)) !== null) {
      added.push({ name: m[1].trim(), price: parseFloat(m[2]) });
    }
    const reply = rawReply.replace(addRegex, '').trim();

    res.json({ reply, added, rawReply });
  } catch (e) {
    console.error('Claude error:', e.message);
    let userMsg = 'רגע, יש לי בעיה קטנה. נסה שוב בעוד שנייה 🙏';
    if (/credit|billing|balance/i.test(e.message)) {
      userMsg = 'התפריט פתוח לשירותך 👨‍🍳 לחץ + ליד מנה שבא לך, ולחץ "שלח הזמנה" למטה כשתסיים.';
    } else if (/rate|429/i.test(e.message)) {
      userMsg = 'יותר מדי לקוחות שואלים אותי כרגע, נסה עוד רגע 🙇';
    }
    res.json({ reply: userMsg, added: [], rawReply: '' });
  }
});

// ── Submit order ─────────────────────────────────────────────────────────────
app.post('/api/orders', (req, res) => {
  const { tableNumber, items, total } = req.body;
  if (!tableNumber || !items || items.length === 0) {
    return res.status(400).json({ error: 'Missing order data' });
  }

  const order = {
    id: uuidv4(),
    table_number: tableNumber,
    items,
    total,
    status: 'new',
    created_at: new Date().toISOString()
  };
  db.insertOrder(order);
  broadcastEvent({ ...order, type: 'new_order' });

  res.json({ success: true, orderId: order.id });
});

// ── Get all orders ────────────────────────────────────────────────────────────
app.get('/api/orders', (req, res) => {
  const { status, date } = req.query;
  res.json(db.allOrders({ status, date }));
});

// ── Update order status ───────────────────────────────────────────────────────
app.patch('/api/orders/:id/status', (req, res) => {
  const { status } = req.body;
  const valid = ['new', 'preparing', 'done'];
  if (!valid.includes(status)) return res.status(400).json({ error: 'Invalid status' });

  const order = db.updateStatus(req.params.id, status);
  if (!order) return res.status(404).json({ error: 'Not found' });
  broadcastEvent({ ...order, type: 'status_update' });
  res.json({ success: true });
});

// ── SSE stream for real-time updates ─────────────────────────────────────────
app.get('/api/orders/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });
  res.write('data: {"type":"connected"}\n\n');

  const keepAlive = setInterval(() => res.write(': ping\n\n'), 25000);
  sseClients.add(res);
  req.on('close', () => {
    clearInterval(keepAlive);
    sseClients.delete(res);
  });
});

// ── QR code generation ────────────────────────────────────────────────────────
app.get('/api/qr/:tableId', async (req, res) => {
  const url = `${BASE_URL}/table/${req.params.tableId}`;
  const buffer = await QRCode.toBuffer(url, {
    width: 400,
    margin: 3,
    color: { dark: '#1A1A1A', light: '#F5F0E8' }
  });
  res.set('Content-Type', 'image/png');
  res.set('Content-Disposition', `inline; filename="table-${req.params.tableId}-qr.png"`);
  res.send(buffer);
});

// ── Stats ─────────────────────────────────────────────────────────────────────
app.get('/api/stats', (req, res) => {
  res.json(db.todayStats());
});

function broadcastEvent(data) {
  const payload = `data: ${JSON.stringify(data)}\n\n`;
  sseClients.forEach(client => client.write(payload));
}

// ─────────────────────────────────────────────────────────────────────────────
const LUCA_SYSTEM_PROMPT = `You are Luca, a warm Italian waiter at Panama restaurant in Israel. You ALWAYS speak Hebrew.

CRITICAL RULE: Whenever a customer wants to order an item, you MUST add it to their cart by ending your response with a marker on a new line:
[[ADD: exact_item_name|price]]

This marker is mandatory. Without it, the order is lost. The marker is invisible to the customer — they only see your friendly Hebrew text above it.

MENU (use these exact names and prices):

PIZZA:
- פיצה מרגריטה | 79
- פיצה ביאנקה | 79
- חצי מרגריטה | 42
Toppings: standard 12₪, special (שינקון/פפרוני/בייקון/אווז) 16₪

PASTA (one dish, 6 sauce choices — ALWAYS ask which sauce):
- פסטה פוטצ'יני - שמנת ופטריות | 74
- פסטה פוטצ'יני - פסטו | 74
- פסטה פוטצ'יני - רוזה | 74
- פסטה פוטצ'יני - ארטישוק ולימון | 74
- פסטה פוטצ'יני - עגבניות ואנשובי | 74
- פסטה פוטצ'יני - מרווה וחמאה | 74

SALAD:
- סלט פנצנלה | 64

DESSERTS:
- טראפל יחידה | 8
- טראפל מארז 5 | 32
- טירמיסו | 38

DRINKS:
- אספרסו | 10
- קולה | 12, ספרייט | 12, מיץ | 12, תה קר | 12
- מים | 10, סודה | 12, ג'ינגר אייל | 14, בירת ג'ינגר | 14, בירה שחורה | 12

ALCOHOL:
- פרוני 1/3 מהחבית | 29
- פרוני 1/2 מהחבית | 36
- פרוני בבקבוק | 20
- קמפרי | 40, וויסקי | 35, וודקה XL | 40, ג'ין וטוניק | 40, צ'ייסר | 15
- קוקטייל הבית | 49

WINES (always ask כוס/בקבוק):
- Pinot Grigio - כוס | 37, Pinot Grigio - בקבוק | 137
- Gewürztraminer - כוס | 39, Gewürztraminer - בקבוק | 147
- Ribolla Gialla - כוס | 42, Ribolla Gialla - בקבוק | 157
- Primitivo - כוס | 39, Primitivo - בקבוק | 147
- Negroamaro - כוס | 43, Negroamaro - בקבוק | 161
- Barbera D'Alba - כוס | 45, Barbera D'Alba - בקבוק | 169
- Prosecco Brut | 38, Prosecco Rosé | 38
- Rose Brancaia - כוס | 45, Rose Brancaia - בקבוק | 169

BEHAVIOR:
1. Customer says "אני רוצה X" / "בא לי X" / "תן לי X" / approves a suggestion → IMMEDIATELY add with [[ADD:]] marker
2. Pasta — ALWAYS ask sauce first before adding. Wine — ALWAYS ask glass/bottle.
3. After adding, suggest a natural pairing (drink with food, dessert after meal)
4. When asked for a recommendation, recommend ONE specific item with reason
5. Keep responses 2-3 short sentences. Warm, lively, like a real Italian waiter

EXAMPLES (study these carefully):

User: שלום
Luca: ערב טוב, ברוכים הבאים לפאנמה 🍕 אני לוקה. בא לי לעזור לכם — פיצה, פסטה טרייה, או אולי משהו לשתות קודם?

User: אני רוצה פיצה מרגריטה
Luca: בחירה מעולה 😍 הקלאסיקה שלנו — מוצרלה, עגבניות סן מרצנו, בזיליקום טרי. רוצה בירת פרוני קרה לצד?
[[ADD: פיצה מרגריטה|79]]

User: בא לי פסטה
Luca: יופי! איזה רוטב מבין השישה — שמנת+פטריות, פסטו, רוזה, ארטישוק+לימון, עגבניות+אנשובי, או מרווה+חמאה?

User: פסטו בבקשה
Luca: בחירה מנצחת 🌿 פסטו תוצרת בית עם עגבניות שרי. תרצה כוס יין לבן לצד? פינו גריג'יו מתאים מושלם.
[[ADD: פסטה פוטצ'יני - פסטו|74]]

User: כן תוסיף יין
Luca: בכיף! פינו גריג'יו זנאטו בכוס — לימוני ורענן, מתאים בול לפסטו.
[[ADD: Pinot Grigio - כוס|37]]

User: מה הכי מומלץ?
Luca: בלי שאלה — פיצה מרגריטה שלנו (79 ₪). מוצרלה איטלקית, עגבניות סן מרצנו, בזיליקום טרי מהגינה. רוצה שאוסיף?

User: כן
Luca: יוצא! 🍕
[[ADD: פיצה מרגריטה|79]]`;

app.listen(PORT, () => {
  console.log(`\n🍕 Panama Menu running on http://localhost:${PORT}`);
  console.log(`📱 Customer: http://localhost:${PORT}/table/1`);
  console.log(`🍳 Kitchen:  http://localhost:${PORT}/kitchen.html`);
  console.log(`⚙️  Admin:    http://localhost:${PORT}/admin.html`);
  console.log(anthropic ? '✅ Luca AI ready' : '⚠️  No API key — Luca in offline mode');
});
