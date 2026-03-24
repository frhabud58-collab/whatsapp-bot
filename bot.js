const { Client, LocalAuth, MessageMedia, Poll } = require('whatsapp-web.js');
const express = require('express');
const http = require('http');
const { Server: IoServer } = require('socket.io');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');
const axios = require('axios');

// ==================== الإعداد ====================
const app = express();
const server = http.createServer(app);
const io = new IoServer(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// ضمان وجود مجلد الوسائط
if (!fs.existsSync('./uploads')) fs.mkdirSync('./uploads');

// ==================== قاعدة البيانات ====================
const DB_PATH = path.join(__dirname, 'db.json');
let db = {
  orders: [],
  sessions_config: {},
  stats: { messagesReceived: 0, messagesSent: 0, activeUsers: 0, totalOrders: 0 }
};

function loadDB() {
  if (fs.existsSync(DB_PATH)) {
    try { db = JSON.parse(fs.readFileSync(DB_PATH, 'utf-8')); } catch (e) { console.error('Error loading DB'); }
  }
}
function saveDB() {
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
}
loadDB();

function getSessionData(sessionId) {
  if (!db.sessions_config[sessionId]) {
    db.sessions_config[sessionId] = {
      config: { 
        companyName: 'أكسفورد للبرمجيات', 
        botMode: 'company',
        externalApiUrl: '', // رابط الربط الخارجي (GET/POST)
        apiMethod: 'POST', // اختيار الطريقة
        adminNumber: '01109699449'
      },
      catalog: { products: [], media: [] }
    };
    saveDB();
  }
  return db.sessions_config[sessionId];
}

const sessions = {};
const userState = {};

// ==================== الربط الخارجي (GET / POST) ====================
async function callExternalApi(sessionId, type, data) {
  const { config } = getSessionData(sessionId);
  if (!config.externalApiUrl) return;

  try {
    if (config.apiMethod === 'POST') {
      await axios.post(config.externalApiUrl, { sessionId, type, ...data });
    } else {
      await axios.get(config.externalApiUrl, { params: { sessionId, type, ...data } });
    }
  } catch (e) { console.error('External API Link Error'); }
}

// ==================== إنشاء الجلسة ====================
async function createSession(sessionId) {
  if (sessions[sessionId]) return sessions[sessionId];
  const safeId = sessionId.replace(/[^a-zA-Z0-9]/g, '_');
  const client = new Client({
    authStrategy: new LocalAuth({ clientId: safeId, dataPath: `./sessions/${safeId}` }),
    puppeteer: { headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] }
  });
  sessions[sessionId] = { client, ready: false, qr: null, id: sessionId };
  client.on('qr', async (qr) => {
    const qrData = await QRCode.toDataURL(qr);
    sessions[sessionId].qr = qrData;
    io.emit('qrUpdate', { id: sessionId, qr: qrData });
  });
  client.on('ready', () => {
    sessions[sessionId].ready = true;
    sessions[sessionId].qr = null;
    io.emit('sessionReady', { id: sessionId, message: 'متصل ومربوط ✅' });
  });
  client.on('message', async (message) => { await handleIncomingMessage(sessionId, message); });
  client.on('vote_update', async (vote) => { await handlePollVote(sessionId, vote); });
  client.initialize().catch(e => console.error('Init Error'));
  return sessions[sessionId];
}

// ==================== أتمتة تفاعلية متكاملة ====================
async function handleIncomingMessage(sessionId, message) {
  if (message.fromMe) return;
  const sender = message.from;
  const text = (message.body || "").trim();
  const lowerText = text.toLowerCase();
  const client = sessions[sessionId].client;
  
  if (!userState[sessionId]) userState[sessionId] = {};
  if (!userState[sessionId][sender]) {
    userState[sessionId][sender] = { step: 'welcome' };
  }
  const session = userState[sessionId][sender];

  // منع تكرار التعامل مع نفس حالة التصويت إن جاءت كنص

  // تفعيل حالة الكتابة
  const chat = await message.getChat();
  await chat.sendStateTyping();

  // إرسال البيانات للرابط الخارجي (GET/POST) فوراً
  await callExternalApi(sessionId, 'incoming_message', { sender, text });

  // تحديث إحصائيات الرسائل المستلمة
  db.stats.messagesReceived++;
  saveDB();

  const isGreeting = lowerText === 'ابدأ' || text.includes('سلام') || text.includes('هلا') || text.includes('hi') || lowerText === 'start';
  
  if (isGreeting) {
    await handleWelcome(sessionId, sender, session);
    return;
  }

  // معالجة خطوة إدخال الاسم للطلب
  if (session.step === 'checkout_info') {
      session.userName = text;
      const orderId = '#' + Math.floor(100000 + Math.random() * 900000);
      const serviceName = session.selectedProduct ? session.selectedProduct.name : 'طلب عرض سعر مخصص';
      
      const newOrder = {
          id: orderId,
          name: text,
          phone: sender.split('@')[0],
          product: serviceName,
          time: new Date().toLocaleString('ar-EG'),
          sessionId: sessionId
      };
      
      db.orders.push(newOrder);
      db.stats.totalOrders = db.orders.length;
      saveDB();
      
      // إرسال إشعار للوحة التحكم
      io.emit('newOrder', newOrder);
      
      await client.sendMessage(sender, `✅ *تم استلام طلبك بنجاح!*\nرقم الطلب: *${orderId}*\n👤 العميل: ${text}\n📦 الخدمة: ${serviceName}\n\nسيقوم فريق *أكسفورد* التقني بدراسة طلبك والتواصل معك عبر هذا الرقم خلال دقائق. شكراً لاختيارك لنا! 🚀`);
      
      session.step = 'welcome';
      
      // إرسال إشعار للإدارة إذا كان الرقم مفعلاً
      const { config } = getSessionData(sessionId);
      if (config.adminNumber) {
          const adminNum = config.adminNumber.includes('@c.us') ? config.adminNumber : `${config.adminNumber}@c.us`;
          await client.sendMessage(adminNum, `🔔 *طلب جديد وارد!*\nرقم: ${orderId}\nالعميل: ${text}\nالهاتف: ${sender.split('@')[0]}\nالخدمة: ${serviceName}`);
      }
      return;
  }

  // دعم الأوامر والميديا
  if (text.includes('سابقة') || text.includes('أعمال')) {
      await handlePortfolio(sessionId, sender);
  } else if (text.includes('خدمات') || text.includes('سعر')) {
      await handleMainMenu(sessionId, sender, session);
  } else if (text === 'العودة للقائمة' || text.includes('القائمة الرئيسية')) {
      await handleWelcome(sessionId, sender, session);
  } else {
    // الذكاء الاصطناعي بدلاً من التوجيه للقائمة مباشرة
    const aiResponse = await askAI(text);
    await client.sendMessage(sender, aiResponse);
    
    // إرسال أزرار مساعدة سريعة
    const poll = new Poll('هل تحتاج لمساعدة أخرى؟', ['القائمة الرئيسية', 'التحدث مع الإدارة'], { allowMultipleAnswers: false });
    await client.sendMessage(sender, poll);
  }
}

// ==================== الذكاء الاصطناعي ====================
async function askAI(userText) {
  // يرجى إدخال مفتاح API الخاص بك من شركة Google Gemini هنا
  // يمكنك الحصول عليه مجاناً من: https://aistudio.google.com/
  const GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'YOUR_GEMINI_API_KEY';
  
  if (GEMINI_API_KEY === 'YOUR_GEMINI_API_KEY') {
     return "🤖 أهلاً بك! الذكاء الاصطناعي (Gemini) مفعل مبدئياً. \n(أنا مساعد ذكي، يمكنني الرد بمجرد أن يقوم المطور بإضافة مفتاح Gemini المجاني في إعداداتي).\n\nكيف يمكنني مساعدتك اليوم؟";
  }
  
  try {
    const response = await axios.post(`https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${GEMINI_API_KEY}`, {
      contents: [{
        parts: [{
          text: `أنت مساعد ذكي لشركة برمجة أكسفورد Oxford. ترد بإيجاز واحترافية وبطريقة جذابة باللغة العربية. لا تطيل في الإجابات.\n\nرسالة العميل: ${userText}`
        }]
      }]
    }, {
      headers: { 'Content-Type': 'application/json' }
    });

    return response.data.candidates[0].content.parts[0].text;
  } catch (error) {
    console.error('Gemini AI Error:', error?.response?.data || error.message);
    return "عذراً، نظام الذكاء الاصطناعي واجه خطأ بسيط أثناء معالجة رسالتك 🤖. هل تود التحدث مع الإدارة أو العودة للقائمة؟";
  }
}

async function handlePollVote(sessionId, vote) {
  const sender = vote.voter;
  
  // تهيئة المستخدم والجلسة لحماية البوت من الأخطاء في حال إعادة تشغيل السيرفر
  if (!userState[sessionId]) userState[sessionId] = {};
  if (!userState[sessionId][sender]) {
    userState[sessionId][sender] = { step: 'browsing' };
  }
  const session = userState[sessionId][sender];

  if (!vote.selectedOptions || vote.selectedOptions.length === 0) return;
  const selected = vote.selectedOptions[0]?.name;
  if (!selected) return;

  const { catalog, config } = getSessionData(sessionId);

  // الخيارات الرئيسية وتوجيهها
  if (selected.includes('تصفح الخدمات') || selected.includes('سعر')) {
    await handleMainMenu(sessionId, sender, session);
  } else if (selected.includes('سابقة الأعمال')) {
    await handlePortfolio(sessionId, sender);
  } else if (selected.includes('الإدارة') || selected.includes('التحدث مع')) {
    await sessions[sessionId].client.sendMessage(sender, `✉️ للتواصل المباشر مع مهندسينا:\n📞 *${config.adminNumber || '01109699449'}*`);
  } else if (selected.includes('القائمة الرئيسية') || selected.includes('العودة')) {
    await handleWelcome(sessionId, sender, session);
  } 
  
  // معالجة اختيار المنتجات من القائمة
  else {
    const product = catalog.products.find(p => selected.includes(p.name));
    if (product) {
        session.step = 'product_selected';
        session.selectedProduct = product;
        const msg = `*${product.emoji} ${product.name}*\n\n📝 الوصف: ${product.description}\n💰 السعر المتوقع: ${product.price}\n\nهل تود تأكيد طلب الخدمة أو الاستفسار عنها؟`;
        const poll = new Poll(msg, ['✅ نعم، اطلب الآن', '🏠 العودة للقائمة'], { allowMultipleAnswers: false });
        await sessions[sessionId].client.sendMessage(sender, poll);
    } else if (selected.includes('نعم، اطلب الآن') || selected.includes('اطلب عرض سعر')) {
        session.step = 'checkout_info';
        await sessions[sessionId].client.sendMessage(sender, "رائع! يسعدنا بدء العمل معك. 🤝\nيرجى إرسال *اسمك بالكامل* لتوثيق هذا الطلب:");
    } else {
        // إذا كان هناك زر ليس له رد مبرمج مسبقاً، نوجهه للذكاء الاصطناعي
        const aiResponse = await askAI(selected);
        await sessions[sessionId].client.sendMessage(sender, aiResponse);
    }
  }
}

// --- مسارات الميديا المتقدمة ---
async function handleWelcome(sessionId, sender, session) {
  const { config } = getSessionData(sessionId);
  session.step = 'main_menu';
  const welcome = config.welcomeMessage || `مرحباً بك في *OXFORD Smart Systems*. 🚀\nنحن نقدم حلولاً برمجية متطورة ومدعومة بالذكاء الاصطناعي.`;
  await sessions[sessionId].client.sendMessage(sender, welcome);
  await showMainPoll(sessionId, sender);
}

async function showMainPoll(sessionId, sender) {
    const options = ['📦 تصفح الخدمات', '🚀 اطلب عرض سعر', '💻 سابقة الأعمال', '🗣️ التحدث مع الإدارة'];
    const poll = new Poll('كيف يمكننا مساعدتك اليوم؟ اختر المسار المطلوب:', options, { allowMultipleAnswers: false });
    await sessions[sessionId].client.sendMessage(sender, poll);
}

async function handlePortfolio(sessionId, sender) {
    const client = sessions[sessionId].client;
    // إرسال صورة وسابقة أعمال
    try {
        const media = await MessageMedia.fromUrl('https://images.unsplash.com/photo-1460925895917-afdab827c52f?w=800');
        await client.sendMessage(sender, media, { caption: "✨ *بعض مشاريعنا الرائدة في أتمتة الأنظمة:*\n\n1️⃣ *نظام أكسفورد للمطاعم:* https://oxfordfresh1.vercel.app\n2️⃣ *منصة الأتمتة الذكية:* https://oxford2.autocoder.cc/\n\nنحن نحول التحديات إلى فرص رقمية! 💻" });
    } catch(e) {
        await client.sendMessage(sender, "✨ *سابقة أعمال أكسفورد:*\n\n1️⃣ https://oxfordfresh1.vercel.app\n2️⃣ https://oxford2.autocoder.cc/\n\nنحن نحول التحديات إلى فرص رقمية! 💻");
    }
}

async function handleMainMenu(sessionId, sender, session) {
  const { catalog } = getSessionData(sessionId);
  session.step = 'browsing';
  
  // استخدام المنتجات من قاعدة البيانات إذا وجدت، وإلا استخدام افتراضية
  let productNames = catalog.products.map(p => `${p.emoji} ${p.name}`);
  if (productNames.length === 0) {
      productNames = ['📱 تطبيقات الموبايل', '🤖 أنظمة الذكاء الاصطناعي'];
  }
  productNames.push('🏠 القائمة الرئيسية');

  const poll = new Poll('تفضل باختيار الخدمة لاستكشاف التفاصيل:', productNames, { allowMultipleAnswers: false });
  await sessions[sessionId].client.sendMessage(sender, poll);
}

// ==================== API الخادم الكامل ====================
app.get('/api/config', (req, res) => res.json({ success: true, ...getSessionData(req.query.sessionId || 'default') }));

app.post('/api/config', (req, res) => {
  const sid = req.query.sessionId || 'default';
  getSessionData(sid); // ضمان وجود الجلسة
  db.sessions_config[sid].config = { ...db.sessions_config[sid].config, ...req.body };
  saveDB();
  res.json({ success: true });
});

app.get('/api/sessions', (req, res) => {
  const list = Object.keys(sessions).map(id => ({
    id, ready: sessions[id].ready, qr: sessions[id].qr
  }));
  res.json({ success: true, sessions: list });
});

app.post('/api/add-session', (req, res) => {
  const { id } = req.body;
  if (!id) return res.json({ success: false, message: 'يرجى إدخال رقم أو اسم للجلسة' });
  createSession(id);
  res.json({ success: true });
});

app.post('/api/delete-session', async (req, res) => {
  const { id } = req.body;
  if (sessions[id]) {
    try { await sessions[id].client.destroy(); } catch (e) {}
    delete sessions[id];
  }
  io.emit('sessionDeleted', { id });
  res.json({ success: true });
});

app.get('/api/orders', (req, res) => {
  res.json({ success: true, orders: db.orders || [] });
});

app.get('/api/stats', (req, res) => {
  res.json({
    success: true,
    ...db.stats,
    activeSessions: Object.values(sessions).filter(s => s.ready).length
  });
});

app.post('/api/catalog/add', (req, res) => {
  const sid = req.query.sessionId || 'default';
  getSessionData(sid);
  const p = { id: Date.now(), emoji: '📦', ...req.body };
  db.sessions_config[sid].catalog.products.push(p);
  saveDB();
  res.json({ success: true });
});

app.post('/api/catalog/delete', (req, res) => {
  const sid = req.query.sessionId || 'default';
  if (db.sessions_config[sid]) {
    db.sessions_config[sid].catalog.products = db.sessions_config[sid].catalog.products.filter(p => p.id !== req.body.id);
    saveDB();
  }
  res.json({ success: true });
});

app.get('/api/catalog', (req, res) => {
  const sid = req.query.sessionId || 'default';
  const data = getSessionData(sid);
  res.json({ success: true, catalog: data.catalog });
});

app.post('/api/catalog/shipping/add', (req, res) => {
  const sid = req.query.sessionId || 'default';
  getSessionData(sid);
  const s = { id: Date.now(), name: req.body.name, price: req.body.price };
  if (!db.sessions_config[sid].catalog.shipping) db.sessions_config[sid].catalog.shipping = [];
  db.sessions_config[sid].catalog.shipping.push(s);
  saveDB();
  res.json({ success: true });
});

app.post('/api/catalog/shipping/delete', (req, res) => {
  const sid = req.query.sessionId || 'default';
  if (db.sessions_config[sid] && db.sessions_config[sid].catalog.shipping) {
    db.sessions_config[sid].catalog.shipping = db.sessions_config[sid].catalog.shipping.filter(s => s.id !== req.body.id);
    saveDB();
  }
  res.json({ success: true });
});

app.post('/api/send-campaign', async (req, res) => {
  const { sessionId, numbers, message, type } = req.body;
  if (!sessions[sessionId] || !sessions[sessionId].ready) {
    return res.json({ success: false, message: 'الجلسة غير متصلة' });
  }
  const client = sessions[sessionId].client;
  let sent = 0;
  for (const num of numbers) {
    try {
      const formattedNum = num.includes('@c.us') ? num : `${num}@c.us`;
      if (type === 'poll') {
        const poll = new Poll(message, ['نعم', 'لا', 'موافق', 'غير موافق'], { allowMultipleAnswers: false });
        await client.sendMessage(formattedNum, poll);
      } else {
        await client.sendMessage(formattedNum, message);
      }
      sent++;
    } catch (e) {
      console.error('Error sending campaign message', e);
    }
  }
  res.json({ success: true, sent });
});

// ==================== Socket.IO للتحديثات الحية ====================
setInterval(() => {
  io.emit('statsUpdate', {
    ...db.stats,
    activeSessions: Object.values(sessions).filter(s => s.ready).length
  });
}, 5000);

const PORT = 3000;
server.listen(PORT, () => {
  console.log(`🚀 OXFORD Platform on port ${PORT}`);
  setTimeout(() => createSession('default'), 2000);
});

