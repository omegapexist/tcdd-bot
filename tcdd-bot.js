const TelegramBot = require('node-telegram-bot-api');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const TG_TOKEN = '8776815460:AAGGCO4DjyZW22t962H7FrPXB7JrXLPbhd0';
const bot = new TelegramBot(TG_TOKEN, { polling: true });
const STATE_FILE = path.join(__dirname, 'tcdd-state.json');

let state = {
  chatIds: [],
  jwtToken: null,
  watchList: [],
  isPaused: false
};

if (fs.existsSync(STATE_FILE)) {
  try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } 
  catch (e) { console.error("State okunamadi", e); }
}

const saveState = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));

// Otomatik Token Yenileyici (Puppeteer)
async function refreshTcddToken() {
  console.log("🔄 Arka planda yeni TCDD Token çekiliyor...");
  try {
    const browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
    const page = await browser.newPage();
    
    // Ağ isteklerini dinleyerek 'Bearer' token yakala
    let foundToken = null;
    page.on('request', request => {
      const headers = request.headers();
      if (headers['authorization'] && headers['authorization'].includes('Bearer ')) {
        foundToken = headers['authorization'];
      }
    });

    // Siteye git
    await page.goto('https://ebilet.tcddtasimacilik.gov.tr', { waitUntil: 'networkidle2', timeout: 30000 });
    
    // Eğer token hemen yakalanamadıysa, anasayfada ufak bir tık (örn: giriş butonu) veya bekleyiş yap
    if (!foundToken) {
      await page.waitForTimeout(3000);
    }
    
    await browser.close();

    if (foundToken) {
      console.log("✅ Yeni Token Başarıyla Yakalandı!");
      state.jwtToken = foundToken;
      state.isPaused = false; // Token geldiyse izlemeyi devam ettir
      saveState();
      return true;
    } else {
      console.log("❌ Token yakalanamadı.");
      return false;
    }
  } catch (err) {
    console.error("Token yenileme hatası:", err.message);
    return false;
  }
}

bot.onText(/\/start/, (msg) => {
  const chatId = msg.chat.id;
  if (!state.chatIds.includes(chatId)) {
    state.chatIds.push(chatId);
    saveState();
  }
  bot.sendMessage(chatId, "Hoş geldin Paşam! 🚂 TCDD Bilet Botu aktif.\n\n" +
    "👉 /add <from_id> <to_id> <DD-MM-YYYY> - Rota izlemeye ekle.\n" +
    "👉 /list - İzlenen rotaları listele.\n" +
    "👉 /remove <index> - Listeden rota sil.\n" +
    "👉 /pause - İzlemeyi geçici durdur.\n" +
    "👉 /resume - İzlemeye devam et.");
});

bot.onText(/\/add (\d+) (\d+) (\d{2}-\d{2}-\d{4})/, async (msg, match) => {
  const chatId = msg.chat.id;
  const fromId = parseInt(match[1]);
  const toId = parseInt(match[2]);
  const date = match[3];
  
  const route = {
    id: Date.now().toString(),
    fromId,
    fromName: "IST/ANKARA", 
    toId,
    toName: "ANKARA/IST",
    date,
    time: "00:00:00",
    notifiedTrains: []
  };
  
  state.watchList.push(route);
  saveState();
  bot.sendMessage(chatId, `✅ Rota Eklendi!\nKalkış ID: ${fromId}\nVarış ID: ${toId}\nTarih: ${date}`);
  
  // Rota eklenince token yoksa hemen çek
  if (!state.jwtToken) {
     bot.sendMessage(chatId, "Token eksik, arka planda TCDD sitesine bağlanıp otomatik token alınıyor. Lütfen bekleyin...");
     const ok = await refreshTcddToken();
     if (ok) bot.sendMessage(chatId, "Sistem hazır, bilet aramaları başladı! 🚀");
     else bot.sendMessage(chatId, "⚠️ Token alınamadı. Lütfen daha sonra tekrar deneyin veya Pi'nin internetini kontrol edin.");
  }
});

bot.onText(/\/list/, (msg) => {
  const chatId = msg.chat.id;
  if (state.watchList.length === 0) return bot.sendMessage(chatId, "İzleme listesi boş.");
  let text = "📋 **İzlenen Rotalar:**\n\n";
  state.watchList.forEach((r, i) => {
    text += `${i + 1}. ${r.fromId} ➡️ ${r.toId} | Tarih: ${r.date}\n`;
  });
  bot.sendMessage(chatId, text);
});

bot.onText(/\/remove (\d+)/, (msg, match) => {
  const chatId = msg.chat.id;
  const index = parseInt(match[1]) - 1;
  if (index >= 0 && index < state.watchList.length) {
    state.watchList.splice(index, 1);
    saveState();
    bot.sendMessage(chatId, "✅ Rota listeden silindi.");
  } else {
    bot.sendMessage(chatId, "Geçersiz index!");
  }
});

bot.onText(/\/pause/, (msg) => {
  state.isPaused = true;
  saveState();
  bot.sendMessage(msg.chat.id, "⏸️ İzleme durduruldu.");
});
bot.onText(/\/resume/, (msg) => {
  state.isPaused = false;
  saveState();
  bot.sendMessage(msg.chat.id, "▶️ İzleme devam ediyor.");
});

async function checkAvailability(route) {
  if (!state.jwtToken) return { error: "TOKEN_MISSING" };
  try {
    const payload = {
      searchRoutes: [{
        departureStationId: route.fromId,
        departureStationName: route.fromName,
        arrivalStationId: route.toId,
        arrivalStationName: route.toName,
        departureDate: `${route.date} ${route.time}`
      }],
      passengerTypeCounts: [{ id: 0, count: 1 }],
      searchReservation: false,
      searchType: "DOMESTIC",
      blTrainTypes: [] // İsteğe bağlı "TURISTIK_TREN"
    };
    
    const res = await axios.post(
      'https://web-api-prod-ytp.tcddtasimacilik.gov.tr/tms/train/train-availability?environment=dev&userId=1',
      payload,
      {
        headers: {
          'Accept': 'application/json',
          'Authorization': state.jwtToken.startsWith('Bearer') ? state.jwtToken : `Bearer ${state.jwtToken}`,
          'Content-Type': 'application/json',
          'Origin': 'https://ebilet.tcddtasimacilik.gov.tr',
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'
        }
      }
    );
    return res.data;
  } catch (err) {
    if (err.response && (err.response.status === 401 || err.response.status === 403)) {
      return { error: "TOKEN_EXPIRED" };
    }
    console.error("TCDD API Error:", err.message);
    return { error: "API_ERROR", msg: err.message };
  }
}

// İzleme Döngüsü (45 saniyede bir)
let isRefreshing = false;
setInterval(async () => {
  if (state.isPaused || state.watchList.length === 0 || state.chatIds.length === 0 || isRefreshing) return;
  if (!state.jwtToken) return;
  
  for (let r of state.watchList) {
    const data = await checkAvailability(r);
    
    if (data.error === "TOKEN_EXPIRED") {
      console.log("Token patladı. Otomatik yenileniyor...");
      isRefreshing = true;
      const ok = await refreshTcddToken();
      isRefreshing = false;
      if (!ok) {
         state.isPaused = true;
         saveState();
         for (const cid of state.chatIds) {
           bot.sendMessage(cid, "⚠️ **TCDD Token otomatik yenilenemedi.** İzleme duraklatıldı. Lütfen daha sonra /resume ile tekrar deneyin.");
         }
      } else {
         for (const cid of state.chatIds) {
           bot.sendMessage(cid, "🔄 Token arka planda başarıyla yenilendi, taramaya devam ediliyor! 🕵️‍♂️");
         }
      }
      return; 
    }
    
    if (data.trainLegs && data.trainLegs[0] && data.trainLegs[0].trainAvailabilities) {
      const trainOptions = data.trainLegs[0].trainAvailabilities[0].trains;
      for (const t of trainOptions) {
        let hasAvailableSeat = false;
        let availableClassesText = "";
        
        if (t.availableFareInfo) {
          for (const fare of t.availableFareInfo) {
            for (const cClass of fare.cabinClasses) {
              if (cClass.availabilityCount > 0 && cClass.cabinClass?.name !== "TEKERLEKLİ SANDALYE") {
                hasAvailableSeat = true;
                availableClassesText += `\n- ${cClass.cabinClass?.name || 'Koltuk'}: ${cClass.availabilityCount} adet`;
              }
            }
          }
        }
        
        if (hasAvailableSeat && !r.notifiedTrains.includes(t.number)) {
          const msg = `🚂 **BİLET BULUNDU!** 🎉\n\n` +
                      `Tarih: ${r.date}\n` +
                      `Tren: ${t.name} (${t.type})\n` +
                      `Boş Yerler:${availableClassesText}\n\n` +
                      `[Hemen TCDD e-Bilet'e Git](https://ebilet.tcddtasimacilik.gov.tr/)`;
          
          for (const cid of state.chatIds) {
            bot.sendMessage(cid, msg, { parse_mode: 'Markdown', disable_web_page_preview: true });
          }
          
          r.notifiedTrains.push(t.number);
          saveState();
        }
      }
    }
  }
}, 45000);

console.log("TCDD Tam Otomatik Bot çalışıyor...");
