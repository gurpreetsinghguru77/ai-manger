import dns from 'dns';
dns.setDefaultResultOrder('ipv4first');

import express from 'express';
import pkg from 'whatsapp-web.js';
import dotenv from 'dotenv';
import fs from 'fs/promises';
import path from 'path';
import { generateReply, summarizeContact, generateOwnerReply, transcribeAudio } from './gemini.js';
import { setWhatsAppClient, scheduledJobs, cancelJob } from './scheduler.js';
import { clearHistory, addMessage } from './history.js';
import { getContactNotes, saveContactManualNotes } from './notes.js';
import { config } from './config.js';
import { Database } from './database.js';
import { getSmartDelay } from './timingEngine.js';
import { EdgeTTS } from '@andresaya/edge-tts';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { exec } from 'child_process';
import util from 'util';

import session from 'express-session';
import ConnectSqlite3 from 'connect-sqlite3';
import passport from 'passport';
import { setupAuth, requireAuth } from './auth.js';

const SQLiteStore = ConnectSqlite3(session);

const { Client, LocalAuth, MessageMedia } = pkg;

// Load environment variables
dotenv.config();

const app = express();
const PORT = process.env.PORT || 3007;

app.use(express.json()); // Parse JSON bodies

// Setup Session Middleware
app.use(
  session({
    store: new SQLiteStore({ db: 'database.sqlite', dir: '.' }),
    secret: process.env.SESSION_SECRET || 'super-secret-key-whatsapp-ai',
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
      secure: process.env.NODE_ENV === 'production',
      httpOnly: true,
    },
  })
);

// Setup Authentication (Passport & Google OAuth)
setupAuth(app);

// Auth Routes
app.get('/auth/google', passport.authenticate('google', { scope: ['profile', 'email'] }));

app.get(
  '/auth/google/callback',
  passport.authenticate('google', { failureRedirect: '/login' }),
  (req, res) => {
    // Successful authentication, redirect to dashboard.
    res.redirect('/');
  }
);

app.get('/auth/me', (req, res) => {
  if (req.isAuthenticated()) {
    res.json({ user: req.user });
  } else {
    res.status(401).json({ error: 'Not authenticated' });
  }
});

app.post('/auth/logout', (req, res) => {
  req.logout((err) => {
    if (err) return res.status(500).json({ error: 'Failed to logout' });
    res.json({ success: true });
  });
});

// Serve static media files from local cache
app.use('/media', express.static('./media_cache'));

let whatsappStatus = 'initializing';
let latestQrCode = '';


// In-memory store for chat logs grouped by contactId
const chatLogsByContact = new Map();

// In-memory cache for contact names mapped by contactId
const contactNames = new Map();

// In-memory cache for contact profile picture URLs
const contactProfilePics = new Map();

// Default User ID for current single-tenant bot until fully integrated
const DEFAULT_USER_ID = 'AI-000001';

// Tracks pending delayed timeouts (chatId -> timeoutId)
const pendingReplies = new Map();

const execPromise = util.promisify(exec);

async function convertToOggOpus(inputPath, outputPath) {
  try {
    const ffmpegPath = ffmpegInstaller.path;
    const cmd = `"${ffmpegPath}" -y -i "${inputPath}" -c:a libopus -ac 1 -ar 48000 -b:a 64k "${outputPath}"`;
    console.log(`[AUDIO-CONVERTER] Converting audio using: ${cmd}`);
    await execPromise(cmd);
    console.log(`[AUDIO-CONVERTER] Audio successfully converted to OGG/Opus.`);
  } catch (err) {
    console.error(`[AUDIO-CONVERTER ERROR] Failed to convert audio:`, err.message);
    throw err;
  }
}

// Helper to load history from DB on startup
async function loadDatabaseToMemory() {
  try {
    const contacts = await Database.getAllContacts(DEFAULT_USER_ID);
    for (const c of contacts) {
      contactNames.set(c.contactId, c.name);
      contactProfilePics.set(c.contactId, c.profilePic);
      const history = await Database.getChatHistory(DEFAULT_USER_ID, c.contactId, 100);
      chatLogsByContact.set(c.contactId, history);
    }
    console.log(`[DATABASE] Loaded ${contacts.length} contacts and their histories into memory.`);
  } catch (err) {
    console.error('[ERROR] Failed to load DB to memory:', err.message);
  }
}
loadDatabaseToMemory();

// Helper to ensure media directory exists
try {
  await fs.mkdir('./media_cache', { recursive: true });
} catch (e) {}

// Helper to download and save message media
async function saveMessageMedia(msg) {
  if (!msg.hasMedia) return null;
  try {
    const media = await msg.downloadMedia();
    if (!media || !media.data) return null;

    // Determine extension
    let ext = 'bin';
    if (media.mimetype) {
      const mimeClean = media.mimetype.split(';')[0];
      const parts = mimeClean.split('/');
      if (parts.length > 1) {
        ext = parts[1];
        if (ext === 'ogg') ext = 'ogg';
      }
    }

    const uniqueId = msg.id.id || Math.random().toString(36).substring(2, 9);
    const filename = `${uniqueId}_${Date.now()}.${ext}`;
    const filePath = path.join('./media_cache', filename);
    const buffer = Buffer.from(media.data, 'base64');
    await fs.writeFile(filePath, buffer);

    return {
      mediaUrl: `/media/${filename}`,
      mimetype: media.mimetype,
      filename: media.filename || filename
    };
  } catch (err) {
    console.error('[ERROR] Failed to save media:', err.message);
    return null;
  }
}

// Initialize Express status dashboard
app.get('/', (req, res) => {
  res.send(`
    <html>
      <head>
        <title>WhatsApp AI Assistant Status</title>
        <style>
          body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; background-color: #f0f2f5; color: #333; margin: 0; padding: 20px; display: flex; flex-direction: column; align-items: center; height: 100vh; box-sizing: border-box; }
          
          /* Header Menu */
          .header-card { background: white; padding: 15px 30px; border-radius: 10px; box-shadow: 0 2px 10px rgba(0,0,0,0.05); max-width: 1200px; width: 100%; display: flex; justify-content: space-between; align-items: center; box-sizing: border-box; margin-bottom: 15px; }
          h1 { color: #075e54; margin: 0; font-size: 20px; }
          h2 { color: #128c7e; font-size: 16px; margin: 0 0 10px 0; }
          
          .tab-btn { background: #f1f5f9; color: #475569; border: 1px solid #cbd5e1; padding: 7px 16px; border-radius: 6px; cursor: pointer; font-size: 13px; font-weight: 500; transition: all 0.2s; margin-right: 8px; }
          .tab-btn:hover { background: #e2e8f0; }
          .tab-btn.active { background: #128c7e; color: white; border-color: #128c7e; }
          .status-badge { display: inline-block; padding: 6px 14px; border-radius: 20px; font-weight: bold; font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; }
          .initializing { background-color: #ffeeba; color: #856404; }
          .qr-ready { background-color: #cce5ff; color: #004085; }
          .ready { background-color: #d4edda; color: #155724; }
          .disconnected { background-color: #f8d7da; color: #721c24; }
          
          /* Chat Dashboard Layout */
          .dashboard-container { display: flex; max-width: 1200px; width: 100%; height: calc(100vh - 120px); background: white; border-radius: 12px; box-shadow: 0 4px 20px rgba(0,0,0,0.06); overflow: hidden; box-sizing: border-box; }
          .chat-list { width: 25%; border-right: 1px solid #e2e8f0; background: #f8fafc; overflow-y: auto; display: flex; flex-direction: column; }
          .chat-area { width: 75%; display: flex; flex-direction: row; background: #fff; }
          .chat-main { width: 65%; display: flex; flex-direction: column; height: 100%; background: #fff; }
          .chat-sidebar { width: 35%; display: flex; flex-direction: column; height: 100%; background: #f8fafc; border-left: 1px solid #e2e8f0; box-sizing: border-box; overflow-y: auto; padding: 15px; text-align: left; }
          
          .notes-card { background: white; border-radius: 8px; border: 1px solid #e2e8f0; padding: 12px; margin-bottom: 15px; box-shadow: 0 1px 3px rgba(0,0,0,0.02); }
          .notes-card h3 { margin: 0 0 8px 0; font-size: 13px; color: #1e293b; text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 1px solid #f1f5f9; padding-bottom: 4px; display: flex; justify-content: space-between; align-items: center; }
          .notes-text { font-size: 12px; color: #475569; line-height: 1.45; white-space: pre-wrap; font-family: inherit; }
          .notes-textarea { width: 100%; height: 100px; border: 1px solid #cbd5e1; border-radius: 6px; padding: 8px; font-size: 12px; resize: none; font-family: inherit; outline: none; margin-top: 5px; box-sizing: border-box; }
          
          .notes-btn { background: #128c7e; color: white; border: none; padding: 6px 12px; border-radius: 4px; cursor: pointer; font-size: 11px; font-weight: bold; transition: background 0.2s; margin-top: 8px; display: inline-flex; align-items: center; justify-content: center; }
          .notes-btn:hover { background: #075e54; }
          
          .chat-item { padding: 12px 15px; border-bottom: 1px solid #f1f5f9; cursor: pointer; transition: background 0.2s; text-align: left; display: flex; align-items: center; }
          .chat-item:hover { background: #f1f5f9; }
          .chat-item.active { background: #e2e8f0; border-left: 4px solid #128c7e; }
          
          .chat-item-info { flex: 1; display: flex; flex-direction: column; overflow: hidden; }
          .chat-item .phone { font-weight: bold; color: #0f172a; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
          .chat-item .last-msg { font-size: 12px; color: #64748b; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 4px; }
          
          .avatar { width: 36px; height: 36px; border-radius: 50%; object-fit: cover; margin-right: 12px; background: #cbd5e1; display: flex; align-items: center; justify-content: center; flex-shrink: 0; color: #475569; font-weight: bold; font-size: 16px; border: 1px solid #e2e8f0; }
          .avatar-header { width: 40px; height: 40px; border-radius: 50%; object-fit: cover; margin-right: 12px; background: #cbd5e1; display: flex; align-items: center; justify-content: center; flex-shrink: 0; color: #475569; font-weight: bold; font-size: 18px; border: 1px solid #e2e8f0; }
          
          .chat-header { padding: 12px 20px; background: #f8fafc; border-bottom: 1px solid #e2e8f0; display: flex; justify-content: space-between; align-items: center; }
          
          /* Conversation bubbles layout */
          .chat-history { flex: 1; padding: 20px; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; background-color: #efeae2; } /* WhatsApp classic beige background */
          .bubble-wrapper { display: flex; flex-direction: column; width: 100%; }
          .bubble { position: relative; padding: 8px 12px; border-radius: 8px; font-size: 14px; line-height: 1.4; max-width: 75%; box-shadow: 0 1px 1px rgba(0,0,0,0.1); }
          .bubble .time { font-size: 9px; color: #64748b; text-align: right; margin-top: 4px; display: block; }
          
          /* Message bubble styling types */
          .bubble.user { background: white; align-self: flex-start; border-top-left-radius: 0; }
          .bubble.owner { background: #d9fdd3; align-self: flex-end; border-top-right-radius: 0; }
          .bubble.bot { background: #e1f5fe; align-self: flex-start; border-top-left-radius: 0; border: 1px dashed #0288d1; }
          
          /* Hover Actions for Editing & Deleting */
          .bubble-actions { display: none; position: absolute; top: -12px; right: 5px; background: white; border: 1px solid #cbd5e1; border-radius: 4px; padding: 3px 6px; gap: 8px; box-shadow: 0 2px 5px rgba(0,0,0,0.08); z-index: 10; }
          .bubble:hover .bubble-actions { display: flex; }
          .bubble-actions span { cursor: pointer; font-size: 11px; transition: transform 0.1s; }
          .bubble-actions span:hover { transform: scale(1.25); }

          .chat-input-bar { padding: 12px 20px; border-top: 1px solid #e2e8f0; display: flex; gap: 10px; background: #f8fafc; align-items: center; }
          .chat-input { flex: 1; padding: 10px 15px; border: 1px solid #cbd5e1; border-radius: 20px; outline: none; font-size: 14px; }
          .send-btn { background: #128c7e; color: white; border: none; padding: 10px 20px; border-radius: 20px; cursor: pointer; font-weight: bold; transition: background 0.2s; }
          .send-btn:hover { background: #075e54; }

          /* Settings Panel Layout */
          .settings-container { display: flex; flex-direction: column; width: 100%; height: calc(100vh - 120px); background: white; border-radius: 12px; box-shadow: 0 4px 20px rgba(0,0,0,0.06); padding: 30px; box-sizing: border-box; overflow-y: auto; text-align: left; max-width: 1200px; }
          .form-group { margin-bottom: 20px; display: flex; flex-direction: column; gap: 6px; }
          .form-group label { font-weight: bold; font-size: 14px; color: #334155; }
          .form-group input, .form-group textarea { padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 6px; outline: none; font-size: 14px; font-family: inherit; width: 100%; box-sizing: border-box; }
          .form-group textarea { resize: vertical; min-height: 85px; }
          
          .rules-list { display: flex; flex-direction: column; gap: 10px; margin-top: 5px; }
          .rule-item { display: flex; gap: 10px; align-items: center; }
          .rule-item input { flex: 1; }
          .delete-rule-btn { background: #ef4444; color: white; border: none; padding: 10px 15px; border-radius: 6px; cursor: pointer; font-size: 13px; font-weight: bold; }
          .delete-rule-btn:hover { background: #dc2626; }
          .add-rule-btn { background: #10b981; color: white; border: none; padding: 10px 18px; border-radius: 6px; cursor: pointer; font-size: 13px; font-weight: bold; align-self: flex-start; margin-top: 5px; }
          .add-rule-btn:hover { background: #059669; }
          
          .save-settings-btn { background: #128c7e; color: white; border: none; padding: 12px 25px; border-radius: 6px; cursor: pointer; font-size: 15px; font-weight: bold; align-self: flex-start; margin-top: 15px; box-shadow: 0 2px 10px rgba(18,140,126,0.2); }
          .save-settings-btn:hover { background: #075e54; }

          .qr-container { display: flex; flex-direction: column; justify-content: center; align-items: center; width: 100%; height: 100%; background: #fff; padding: 40px; box-sizing: border-box; }
          .instructions { color: #666; font-size: 13px; line-height: 1.5; margin-top: 10px; }
        </style>
      </head>
      <body>
        <div class="header-card">
          <div style="display: flex; align-items: center;">
            <h1 style="margin-right: 25px;">WhatsApp AI Assistant</h1>
            ${whatsappStatus === 'ready' ? `
              <button class="tab-btn active" id="chat-tab-btn" onclick="switchTab('chat')">💬 Chats</button>
              <button class="tab-btn" id="settings-tab-btn" onclick="switchTab('settings')">⚙️ Settings</button>
            ` : ''}
          </div>
          <div class="status-container">
            <span id="status-badge" class="status-badge ${whatsappStatus}">${whatsappStatus}</span>
          </div>
        </div>

        ${whatsappStatus === 'qr-ready' && latestQrCode ? `
          <div class="dashboard-container" style="justify-content: center; align-items: center; background: white;">
            <div class="qr-container">
              <h2>Scan QR Code</h2>
              <p>Scan this QR code with your WhatsApp app (Linked Devices) to login:</p>
              <div id="qrcode" style="margin: 20px 0;"></div>
              <p class="instructions">Open WhatsApp > Tap Menu or Settings > Linked Devices > Link a Device.</p>
            </div>
          </div>
        ` : `
          <!-- Chat Dashboard View -->
          <div class="dashboard-container" id="chat-dashboard-view">
            <div class="chat-list" id="chat-list">
              <div style="padding: 20px; color: #888; text-align: center;">Loading chats...</div>
            </div>
            <div class="chat-area" id="chat-area">
              <div style="display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100%; color: #888;">
                <p style="font-size: 16px;">Select a conversation from the left to start chatting</p>
              </div>
            </div>
          </div>

          <!-- Configuration Settings View -->
          <div class="settings-container" id="settings-view" style="display: none;">
            <h2>Assistant Configuration Panel</h2>
            <p style="color: #64748b; font-size: 13px; margin-top: 0; margin-bottom: 20px;">Edit Assistant Profile details and Custom Rules. Saves directly to config.js.</p>
            
            <div class="form-group">
              <label for="ownerName">Owner Name:</label>
              <input type="text" id="ownerName" placeholder="e.g. Gurpreet" />
            </div>

            <div class="form-group">
              <label for="role">AI Assistant Role:</label>
              <input type="text" id="role" placeholder="e.g. Personal AI Assistant" />
            </div>

            <div class="form-group">
              <label for="aboutOwner">About Owner description (for AI context):</label>
              <textarea id="aboutOwner" placeholder="Write context about Gurpreet..."></textarea>
            </div>

            <div class="form-group">
              <label for="status">Current Status (when you are busy):</label>
              <textarea id="status" placeholder="What is Gurpreet doing right now?"></textarea>
            </div>

            <div class="form-group">
              <label for="delay">Auto-Reply Delay Time (Seconds):</label>
              <input type="number" id="delay" placeholder="e.g. 20 (Set to 0 to reply instantly)" min="0" />
            </div>

            <div class="form-group">
              <label>Custom Rules & Guidelines (Double-click to edit or delete):</label>
              <div class="rules-list" id="rules-list">
                <!-- Rules loaded here -->
              </div>
              <button class="add-rule-btn" onclick="addRule()">+ Add Guideline Rule</button>
            </div>

            <button class="save-settings-btn" onclick="saveSettings()">Save Configuration</button>
          </div>
        `}

        <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"></script>
        <script>
          const qrText = "${latestQrCode}";
          if (qrText && document.getElementById("qrcode")) {
            new QRCode(document.getElementById("qrcode"), {
              text: qrText,
              width: 256,
              height: 256,
              colorDark : "#000000",
              colorLight : "#ffffff",
              correctLevel : QRCode.CorrectLevel.H
            });
          }

          let activeChatId = null;
          let renderedChatId = null; // Track currently rendered chat layout structure
          let currentStatus = "${whatsappStatus}";
          let chatsData = {};
          let configData = {};
          let activeTab = 'chat';
          let rulesArray = [];

          function switchTab(tab) {
            activeTab = tab;
            const chatBtn = document.getElementById('chat-tab-btn');
            const settingsBtn = document.getElementById('settings-tab-btn');
            if (chatBtn) chatBtn.className = 'tab-btn' + (tab === 'chat' ? ' active' : '');
            if (settingsBtn) settingsBtn.className = 'tab-btn' + (tab === 'settings' ? ' active' : '');
            
            renderMainView();
          }

          function renderMainView() {
            const chatContainer = document.getElementById('chat-dashboard-view');
            const settingsContainer = document.getElementById('settings-view');
            if (!chatContainer || !settingsContainer) return;

            if (activeTab === 'chat') {
              chatContainer.style.display = 'flex';
              settingsContainer.style.display = 'none';
              renderChatList();
              renderChatArea();
            } else {
              chatContainer.style.display = 'none';
              settingsContainer.style.display = 'flex';
              populateSettingsForm();
            }
          }

          function populateSettingsForm() {
            if (!configData) return;
            const assistant = configData.assistant || {};
            
            document.getElementById('ownerName').value = assistant.ownerName || '';
            document.getElementById('role').value = assistant.role || '';
            document.getElementById('aboutOwner').value = assistant.aboutOwner || '';
            document.getElementById('status').value = assistant.status || '';
            document.getElementById('delay').value = (configData.ai && configData.ai.autoReplyDelayMs) ? (configData.ai.autoReplyDelayMs / 1000) : 0;
            
            if (rulesArray.length === 0) {
              rulesArray = [...(assistant.customRules || [])];
            }
            renderRulesList();
          }

          function renderRulesList() {
            const container = document.getElementById('rules-list');
            if (!container) return;

            container.innerHTML = rulesArray.map((rule, idx) => \`
              <div class="rule-item">
                <input type="text" value="\${rule.replace(/"/g, '&quot;')}" onchange="updateRule(\${idx}, this.value)" placeholder="Enter custom AI rule here..." />
                <button class="delete-rule-btn" onclick="deleteRule(\${idx})">Delete</button>
              </div>
            \`).join('');
          }

          function updateRule(idx, val) {
            rulesArray[idx] = val;
          }

          function deleteRule(idx) {
            rulesArray.splice(idx, 1);
            renderRulesList();
          }

          function addRule() {
            rulesArray.push('');
            renderRulesList();
          }

          async function saveSettings() {
            const ownerName = document.getElementById('ownerName').value.trim();
            const role = document.getElementById('role').value.trim();
            const aboutOwner = document.getElementById('aboutOwner').value.trim();
            const status = document.getElementById('status').value.trim();
            const delaySec = Number(document.getElementById('delay').value) || 0;

            const updatedConfig = {
              assistant: {
                ownerName,
                role,
                aboutOwner,
                status,
                customRules: rulesArray.filter(r => r.trim() !== '')
              },
              ai: {
                autoReplyDelayMs: delaySec * 1000
              }
            };

            try {
              const response = await fetch('/api/settings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(updatedConfig)
              });
              const data = await response.json();
              if (data.success) {
                alert('Configuration settings saved successfully!');
                updateDashboard();
              } else {
                alert('Save failed: ' + data.error);
              }
            } catch (e) {
              alert('Save failed: ' + e.message);
            }
          }

          async function deleteMessage(messageId) {
            if (!activeChatId || !confirm('Are you sure you want to delete/recall this message for everyone?')) return;
            try {
              const res = await fetch('/api/delete-message', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chatId: activeChatId, messageId: messageId })
              });
              const data = await res.json();
              if (data.success) {
                updateDashboard();
              } else {
                alert('Failed to delete message: ' + data.error);
              }
            } catch (e) {
              alert('Error deleting message: ' + e.message);
            }
          }

          async function editMessage(messageId, currentText) {
            if (!activeChatId) return;
            const newText = prompt('Edit your sent message:', currentText);
            if (newText === null) return; // Cancelled
            if (newText.trim() === '') {
              alert('Message cannot be empty. Use Delete instead.');
              return;
            }
            try {
              const res = await fetch('/api/edit-message', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chatId: activeChatId, messageId: messageId, newText: newText.trim() })
              });
              const data = await res.json();
              if (data.success) {
                updateDashboard();
              } else {
                alert('Failed to edit message: ' + data.error);
              }
            } catch (e) {
              alert('Error editing message: ' + e.message);
            }
          }

          async function sendMessage() {
            const input = document.getElementById('message-input');
            if (!input || !input.value.trim() || !activeChatId) return;

            const message = input.value.trim();
            input.value = '';

            // Optimistic update locally
            const historyContainer = document.getElementById('chat-history');
            if (historyContainer) {
              const newMsgHtml = \`
                <div class="bubble-wrapper">
                  <div class="bubble owner">
                    <strong>Me:</strong> \${message}
                    <span class="time">\${new Date().toLocaleTimeString()}</span>
                  </div>
                </div>
              \`;
              historyContainer.innerHTML += newMsgHtml;
              historyContainer.scrollTop = historyContainer.scrollHeight;
            }

            try {
              await fetch('/api/send', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ to: activeChatId, message: message })
              });
              updateDashboard();
            } catch (e) {
              console.error('Failed to send message:', e);
            }
          }

          function handleKeyPress(event) {
            if (event.key === 'Enter') {
              sendMessage();
            }
          }

          function selectChat(contactId) {
            activeChatId = contactId;
            renderedChatId = null; // force layout reset
            renderChatArea();
            renderChatList();
            loadNotes(contactId);
          }

          async function loadNotes(contactId) {
            if (!contactId) return;
            try {
              const res = await fetch('/api/notes/' + encodeURIComponent(contactId));
              const notes = await res.json();
              
              const summaryContainer = document.getElementById('ai-summary-container');
              const notesArea = document.getElementById('manual-notes-area');
              
              if (summaryContainer) {
                summaryContainer.innerHTML = notes.aiSummary ? notes.aiSummary.replace(/\n/g, '<br>') : 'No summary generated yet. Click "Refresh" to generate.';
              }
              if (notesArea) {
                notesArea.value = notes.manualNotes || '';
              }
            } catch (err) {
              console.error('Failed to load notes:', err);
            }
          }

          async function saveManualNotes() {
            if (!activeChatId) return;
            const notesArea = document.getElementById('manual-notes-area');
            if (!notesArea) return;
            const text = notesArea.value;
            try {
              const res = await fetch('/api/notes/' + encodeURIComponent(activeChatId), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ manualNotes: text })
              });
              const data = await res.json();
              if (data.success) {
                alert('Notes saved successfully!');
              } else {
                alert('Save failed: ' + data.error);
              }
            } catch (err) {
              alert('Save failed: ' + err.message);
            }
          }

          async function refreshAiSummary() {
            if (!activeChatId) return;
            const summaryContainer = document.getElementById('ai-summary-container');
            if (summaryContainer) {
              summaryContainer.innerHTML = '<i>Refreshing AI Summary... Please wait...</i>';
            }
            try {
              const res = await fetch('/api/notes/' + encodeURIComponent(activeChatId) + '/refresh', {
                method: 'POST'
              });
              const data = await res.json();
              if (data.success) {
                summaryContainer.innerHTML = data.aiSummary ? data.aiSummary.replace(/\n/g, '<br>') : 'No summary generated.';
              } else {
                alert('Failed to refresh summary: ' + data.error);
                loadNotes(activeChatId);
              }
            } catch (err) {
              alert('Failed to refresh summary: ' + err.message);
              loadNotes(activeChatId);
            }
          }

          function renderChatList() {
            const listContainer = document.getElementById('chat-list');
            if (!listContainer) return;

            const chatKeys = Object.keys(chatsData);
            if (chatKeys.length === 0) {
              listContainer.innerHTML = '<div style="padding: 20px; color: #888; text-align: center; font-size: 13px;">No active conversations. Waiting for messages...</div>';
              return;
            }

            listContainer.innerHTML = chatKeys.map(contactId => {
              const chat = chatsData[contactId];
              const lastEntry = chat.history[chat.history.length - 1];
              let lastMsgText = '';
              if (lastEntry) {
                if (lastEntry.text) lastMsgText = lastEntry.text;
                else if (lastEntry.mediaUrl) lastMsgText = '📎 File Attachment';
              }
              const isActive = contactId === activeChatId ? 'active' : '';

              const avatarHtml = chat.profilePic ? 
                \`<img src="\${chat.profilePic}" class="avatar" />\` :
                \`<div class="avatar">👤</div>\`;

              const displayName = chat.name + ' <span style="font-size: 10px; color: #64748b; font-weight: normal; margin-left: 4px;">(+' + chat.phone + ')</span>';

              return \`
                <div class="chat-item \${isActive}" onclick="selectChat('\${contactId}')">
                  \${avatarHtml}
                  <div class="chat-item-info">
                    <div class="phone">\${displayName}</div>
                    <div class="last-msg">\${lastMsgText}</div>
                  </div>
                </div>
              \`;
            }).join('');
          }

          function renderChatArea() {
            const areaContainer = document.getElementById('chat-area');
            if (!areaContainer) return;

            if (!activeChatId || !chatsData[activeChatId]) {
              areaContainer.innerHTML = \`
                <div style="display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100%; color: #888;">
                  <p style="font-size: 16px;">Select a conversation from the left to start chatting</p>
                </div>
              \`;
              renderedChatId = null;
              return;
            }

            const chat = chatsData[activeChatId];
            const chatHeaderName = chat.name + ' <span style="font-size: 11px; color: #64748b; font-weight: normal; margin-left: 6px;">(+' + chat.phone + ')</span>';
            
            // Render basic layout only once when selecting a new chat (to preserve input box focus)
            if (renderedChatId !== activeChatId) {
              const headerAvatarHtml = chat.profilePic ?
                \`<img src="\${chat.profilePic}" class="avatar-header" />\` :
                \`<div class="avatar-header">👤</div>\`;

              areaContainer.innerHTML = \`
                <div class="chat-main">
                  <div class="chat-header">
                    <div style="display: flex; align-items: center;">
                      \${headerAvatarHtml}
                      <div style="display: flex; flex-direction: column; text-align: left;">
                        <span style="font-weight: bold; color: #0f172a; font-size: 14px;">\${chatHeaderName}</span>
                      </div>
                    </div>
                    <span style="font-size: 11px; color: #128c7e; font-weight: bold;">Connected</span>
                  </div>
                  <div class="chat-history" id="chat-history"></div>
                  <div class="chat-input-bar">
                    <input type="text" class="chat-input" id="message-input" placeholder="Type a message..." onkeypress="handleKeyPress(event)" />
                    <button class="send-btn" onclick="sendMessage()">Send</button>
                  </div>
                </div>
                <div class="chat-sidebar" id="chat-sidebar">
                  <div class="notes-card">
                    <h3>🤖 AI Summary & Insights <span style="font-size: 10px; color: #128c7e; font-weight: normal; cursor: pointer; text-decoration: underline;" onclick="refreshAiSummary()">🔄 Refresh</span></h3>
                    <div class="notes-text" id="ai-summary-container">Loading summary...</div>
                  </div>
                  <div class="notes-card">
                    <h3>📝 Important Notes</h3>
                    <textarea class="notes-textarea" id="manual-notes-area" placeholder="Write custom notes for this contact (e.g. key details, follow-ups)..."></textarea>
                    <button class="notes-btn" onclick="saveManualNotes()">💾 Save Note</button>
                  </div>
                </div>
              \`;
              renderedChatId = activeChatId;
            }

            const historyContainer = document.getElementById('chat-history');
            if (!historyContainer) return;

            // Build chat history list bubbles with hover edit/delete menu and media viewer
            const historyHtml = chat.history.map(msg => {
              let bubbleClass = 'user';
              let senderName = 'User';
              let actionsHtml = '';
              let mediaHtml = '';

              if (msg.mediaUrl) {
                const mime = msg.mimetype || '';
                if (mime.startsWith('image/')) {
                  mediaHtml = \`<img src="\${msg.mediaUrl}" style="max-width: 280px; border-radius: 8px; margin-top: 8px; display: block; box-shadow: 0 1px 3px rgba(0,0,0,0.15);" />\`;
                } else if (mime.startsWith('video/')) {
                  mediaHtml = \`<video src="\${msg.mediaUrl}" controls style="max-width: 280px; border-radius: 8px; margin-top: 8px; display: block; box-shadow: 0 1px 3px rgba(0,0,0,0.15);"></video>\`;
                } else if (mime.startsWith('audio/')) {
                  mediaHtml = \`<audio src="\${msg.mediaUrl}" controls style="max-width: 250px; margin-top: 8px; display: block;"></audio>\`;
                } else {
                  mediaHtml = \`
                    <a href="\${msg.mediaUrl}" target="_blank" style="display: inline-flex; align-items: center; gap: 8px; background: #e2e8f0; color: #1e293b; padding: 8px 12px; border-radius: 6px; text-decoration: none; font-size: 13px; margin-top: 8px; font-weight: 500; border: 1px solid #cbd5e1;">
                      📄 Download \${msg.filename || 'File'}
                    </a>
                  \`;
                }
              }

              const escapedText = msg.text ? msg.text.replace(/'/g, "\\\\'") : '';
              
              if (msg.sender === 'bot') {
                bubbleClass = 'bot';
                senderName = 'AI Assistant';
                if (msg.id) {
                  actionsHtml = \`
                    <div class="bubble-actions">
                      <span onclick="editMessage('\${msg.id}', '\${escapedText}')" title="Edit Message">✏️ Edit</span>
                      <span onclick="deleteMessage('\${msg.id}')" title="Delete for Everyone" style="color: #ef4444; margin-left: 8px;">🗑️ Delete</span>
                    </div>
                  \`;
                }
              } else if (msg.sender === 'owner') {
                bubbleClass = 'owner';
                senderName = 'Me';
                if (msg.id) {
                  actionsHtml = \`
                    <div class="bubble-actions">
                      <span onclick="editMessage('\${msg.id}', '\${escapedText}')" title="Edit Message">✏️ Edit</span>
                      <span onclick="deleteMessage('\${msg.id}')" title="Delete for Everyone" style="color: #ef4444; margin-left: 8px;">🗑️ Delete</span>
                    </div>
                  \`;
                }
              }

              return \`
                <div class="bubble-wrapper">
                  <div class="bubble \${bubbleClass}">
                    <strong>\${senderName}</strong>\${msg.text ? ': ' + msg.text : ''}
                    \${mediaHtml}
                    <span class="time">\${msg.timestamp}</span>
                    \${actionsHtml}
                  </div>
                </div>
              \`;
            }).join('');

            // Preserve scroll position check
            const wasAtBottom = (historyContainer.scrollHeight - historyContainer.scrollTop - historyContainer.clientHeight < 60);

            // Only replace content if there are actual updates (prevents cursor steal/scroll jump)
            if (historyContainer.innerHTML !== historyHtml) {
              historyContainer.innerHTML = historyHtml;
              if (wasAtBottom) {
                historyContainer.scrollTop = historyContainer.scrollHeight;
              }
            }
          }

          async function updateDashboard() {
            try {
              const res = await fetch('/status');
              const data = await res.json();
              
              if (currentStatus !== data.status) {
                window.location.reload();
                return;
              }

              // Update badge
              const badge = document.getElementById('status-badge');
              if (badge) {
                badge.className = 'status-badge ' + data.status;
                badge.innerText = data.status;
              }

              // Update data
              chatsData = data.chats || {};
              configData = data.config || {};

              // Render based on active view tab
              if (activeTab === 'chat') {
                renderChatList();
                if (activeChatId) {
                  renderChatArea();
                }
              }
            } catch (e) {
              console.error('Error fetching status:', e);
            }
          }

          // Run polling every 2 seconds
          updateDashboard();
          setInterval(updateDashboard, 2000);
        </script>
      </body>
    </html>
  `);
});

// Endpoint to send messages directly from the dashboard
app.post('/api/send', async (req, res) => {
  const { to, message } = req.body;
  if (!to || !message) {
    return res.status(400).json({ error: 'Missing to or message parameters' });
  }

  try {
    let formattedTo = to;
    if (!to.includes('@')) {
      formattedTo = `${to}@c.us`;
    }

    // Send the message on WhatsApp
    const sentMsg = await client.sendMessage(formattedTo, message);

    // Save to history locally as 'owner'
    const msgData = {
      id: sentMsg.id._serialized,
      timestamp: new Date().toLocaleTimeString(),
      sender: 'owner',
      text: message,
      mediaUrl: null,
      mimetype: null,
      filename: null
    };
    const chatHistory = chatLogsByContact.get(formattedTo) || [];
    chatHistory.push(msgData);
    chatLogsByContact.set(formattedTo, chatHistory);
    Database.saveMessage(DEFAULT_USER_ID, formattedTo, msgData);

    console.log(`[OUTGOING-DASHBOARD] To: ${formattedTo} | Msg: "${message}"`);
    res.json({ success: true });

  } catch (err) {
    console.error('[ERROR] Failed to send message from dashboard:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Endpoint to delete/recall a message
app.post('/api/delete-message', async (req, res) => {
  const { chatId, messageId } = req.body;
  if (!chatId || !messageId) {
    return res.status(400).json({ error: 'Missing parameters' });
  }

  try {
    const chat = await client.getChatById(chatId);
    const messages = await chat.fetchMessages({ limit: 50 });
    const targetMsg = messages.find(m => m.id._serialized === messageId);

    if (targetMsg) {
      await targetMsg.delete(true); // Delete/recall for everyone

      // Clear from local UI memory logs
      const chatHistory = chatLogsByContact.get(chatId) || [];
      const updatedHistory = chatHistory.filter(m => m.id !== messageId);
      chatLogsByContact.set(chatId, updatedHistory);
      Database.deleteMessage(messageId);

      console.log(`[DELETED-MESSAGE] ID: ${messageId} recalled in chat: ${chatId}`);
      res.json({ success: true });
    } else {
      // Fallback: clear locally from memory anyway if it is missing on WhatsApp
      const chatHistory = chatLogsByContact.get(chatId) || [];
      const updatedHistory = chatHistory.filter(m => m.id !== messageId);
      chatLogsByContact.set(chatId, updatedHistory);
      Database.deleteMessage(messageId);
      res.json({ success: true, warning: 'Message cleared locally' });
    }
  } catch (err) {
    console.error('[ERROR] Failed to delete message:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Endpoint to edit a previously sent message
app.post('/api/edit-message', async (req, res) => {
  const { chatId, messageId, newText } = req.body;
  if (!chatId || !messageId || !newText) {
    return res.status(400).json({ error: 'Missing parameters' });
  }

  try {
    const chat = await client.getChatById(chatId);
    const messages = await chat.fetchMessages({ limit: 50 });
    const targetMsg = messages.find(m => m.id._serialized === messageId);

    if (targetMsg) {
      await targetMsg.edit(newText); // Edit message content on WhatsApp

      // Update local memory log
      const chatHistory = chatLogsByContact.get(chatId) || [];
      const msgObj = chatHistory.find(m => m.id === messageId);
      if (msgObj) {
        msgObj.text = newText;
        Database.updateMessageText(messageId, newText);
      }
      chatLogsByContact.set(chatId, chatHistory);

      console.log(`[EDITED-MESSAGE] ID: ${messageId} in chat: ${chatId} changed to: "${newText}"`);
      res.json({ success: true });
    } else {
      res.status(404).json({ error: 'Message not found on WhatsApp' });
    }
  } catch (err) {
    console.error('[ERROR] Failed to edit message:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Endpoint to update config.js dynamically from Settings UI panel
app.post('/api/settings', async (req, res) => {
  const { assistant, ai } = req.body;
  if (!assistant || !ai) {
    return res.status(400).json({ error: 'Missing configuration payload' });
  }

  try {
    // Update local mutable configurations in-memory
    config.assistant = assistant;
    config.ai.autoReplyDelayMs = Number(ai.autoReplyDelayMs);

    // Serialize object representation and rewrite config.js
    const fileContent = `/**
 * Configuration file for the WhatsApp Personal AI Assistant.
 * Updated dynamically via Admin Settings Dashboard.
 */

export const config = ${JSON.stringify(config, null, 2)};
`;
    await fs.writeFile('./config.js', fileContent, 'utf-8');
    console.log('[SYSTEM] Configuration settings updated in config.js');
    res.json({ success: true });

  } catch (err) {
    console.error('[ERROR] Failed to write settings to config.js:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Endpoint to get notes (AI Summary + Manual Notes) for a contact
app.get('/api/notes/:contactId', async (req, res) => {
  const contactId = req.params.contactId;
  const notes = await getContactNotes(DEFAULT_USER_ID, contactId);
  res.json(notes);
});

// Endpoint to save manual notes for a contact
app.post('/api/notes/:contactId', async (req, res) => {
  const contactId = req.params.contactId;
  const { manualNotes } = req.body;
  await saveContactManualNotes(DEFAULT_USER_ID, contactId, manualNotes || '');
  res.json({ success: true });
});

// Endpoint to force regenerate the AI summary for a contact
app.post('/api/notes/:contactId/refresh', async (req, res) => {
  const contactId = req.params.contactId;
  const chatHistory = chatLogsByContact.get(contactId) || [];
  try {
    const newSummary = await summarizeContact(contactId, chatHistory);
    res.json({ success: true, aiSummary: newSummary });
  } catch (err) {
    console.error('[ERROR] Failed to refresh AI summary:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Endpoint to cancel a scheduled message
app.post('/api/schedule/cancel', (req, res) => {
  const { jobId } = req.body;
  if (!jobId) return res.status(400).json({ error: 'jobId is required' });
  const success = cancelJob(jobId);
  res.json({ success });
});

app.get('/api/status', async (req, res) => {
  const chats = [];
  for (const [contactId, history] of chatLogsByContact.entries()) {
    const notes = await getContactNotes(DEFAULT_USER_ID, contactId);
    chats.push({
      contactId: contactId,
      name: contactNames.get(contactId) || contactId.split('@')[0],
      profilePic: contactProfilePics.get(contactId) || null,
      history: history,
      notes: notes
    });
  }

  res.json({
    status: whatsappStatus,
    latestQrCode: whatsappStatus === 'qr-ready' ? latestQrCode : '',
    pendingQueue: Array.from(pendingReplies.keys()).map(k => k.split('@')[0]),
    chats: chats,
    scheduledTasks: Array.from(scheduledJobs.entries()).map(([jobId, data]) => ({
      jobId,
      contactId: data.contactId,
      contactName: contactNames.get(data.contactId) || data.contactId.split('@')[0],
      message: data.message,
      date: data.date.toISOString()
    })),
    config: config,
    timestamp: new Date().toISOString()
  });
});

app.listen(PORT, () => {
  console.log(`[EXPRESS] Status server running on http://localhost:${PORT}`);
});

// Endpoint for Dashboard Owner <-> AI Chat
app.post('/api/owner/chat', async (req, res) => {
  const { message } = req.body;
  if (!message) return res.status(400).json({ error: 'Message is required' });
  
  try {
    const aiResponseText = await generateOwnerReply(message);
    res.json({ reply: aiResponseText });
  } catch (err) {
    console.error('[OWNER-CHAT] Error generating owner reply:', err);
    res.status(500).json({ error: 'Failed to generate AI response' });
  }
});

// Initialize WhatsApp Web Client
console.log('[WHATSAPP] Initializing client...');
const client = new Client({
  authStrategy: new LocalAuth({
    dataPath: './.wwebjs_auth' // Stores session file locally to survive restarts
  }),
  puppeteer: {
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    headless: true, // Runs in the background
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--no-first-run',
      '--no-zygote',
      '--disable-gpu'
    ]
  }
});

// Pass client to scheduler for executing delayed tasks
setWhatsAppClient(client);

// Event: QR Code received (required for authentication)
client.on('qr', (qr) => {
  whatsappStatus = 'qr-ready';
  latestQrCode = qr;
  console.log('\n[WHATSAPP] QR Code generated! Please open http://localhost:3007 in your web browser to scan it.');
});

// Preload active chats and messages from WhatsApp history to populate the dashboard instantly
async function preloadRecentChats() {
  console.log('[WHATSAPP] Preloading recent chats in 5 seconds...');
  await new Promise(resolve => setTimeout(resolve, 5000));
  try {
    const fetchPromise = client.getChats();
    const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('getChats timeout')), 20000));
    const chats = await Promise.race([fetchPromise, timeoutPromise]);
    
    // Filter to active personal chats, limit to top 50
    const personalChats = chats.filter(c => !c.isGroup && !c.isReadOnly && (c.id.server === 'c.us' || c.id.server === 'lid')).slice(0, 50);
    
    for (const chat of personalChats) {
      const contactId = chat.id._serialized;
      const contact = await chat.getContact();
      
      // Normalize LID contacts to canonical phone-based JID (@c.us)
      const canonicalId = contact.number ? `${contact.number}@c.us` : contactId;
      
      const displayName = contact.name || contact.pushname || contact.number || canonicalId.split('@')[0];
      let profilePic = null;
      try {
        profilePic = await client.getProfilePicUrl(contactId);
      } catch (_) {}
      
      contactNames.set(canonicalId, displayName);
      contactProfilePics.set(canonicalId, profilePic || '');

      const messages = await chat.fetchMessages({ limit: 15 });
      const localHistory = [];
      
      for (const msg of messages) {
        let sender = 'user';
        if (msg.fromMe) {
          sender = (msg.body && msg.body.includes("🤖 _Gurpreet's AI Assistant_")) ? 'bot' : 'owner';
        }

        let mediaData = null;
        if (msg.hasMedia) {
          mediaData = {
            mediaUrl: null,
            mimetype: msg.type === 'image' ? 'image/jpeg' : (msg.type === 'video' ? 'video/mp4' : 'application/octet-stream'),
            filename: msg.filename || 'attachment'
          };
        }

        const msgData = {
          id: msg.id._serialized,
          timestamp: new Date(msg.timestamp * 1000).toISOString(),
          sender,
          text: msg.body || '',
          mediaUrl: mediaData ? mediaData.mediaUrl : null,
          mimetype: mediaData ? mediaData.mimetype : null,
          filename: mediaData ? mediaData.filename : null
        };

        localHistory.push(msgData);
        Database.saveMessage(DEFAULT_USER_ID, canonicalId, msgData);
      }
      
      chatLogsByContact.set(canonicalId, localHistory);
      Database.saveContact(DEFAULT_USER_ID, canonicalId, displayName, profilePic || '');
    }
    console.log(`[WHATSAPP] Successfully preloaded ${personalChats.length} chats!`);
  } catch (err) {
    console.error('[ERROR] Failed to preload chats:', err.message);
  }
}

// Event: Client successfully authenticated and ready
client.on('ready', () => {
  whatsappStatus = 'ready';
  latestQrCode = '';
  console.log('\n=============================================');
  console.log('  [SUCCESS] WhatsApp AI Assistant is READY!  ');
  console.log('=============================================\n');
  preloadRecentChats().catch(console.error);
});

// Helper to process and deliver AI replies (handles auto-switcher commands)
async function handleAiReply(msg, reply, messageText) {
  const contact = await msg.getContact();
  const canonicalId = contact.number ? `${contact.number}@c.us` : msg.from;

  if (reply.startsWith('__IMAGE__:')) {
    const prompt = reply.substring(10).trim();
    console.log(`[AUTO-SWITCHER] Detected IMAGE generation request. Prompt: "${prompt}"`);
    try {
      await msg.reply('🎨 *Generating your image... Please wait.*');
      const imageUrl = `https://image.pollinations.ai/p/${encodeURIComponent(prompt)}?width=1024&height=1024&nologo=true`;
      const res = await fetch(imageUrl);
      if (!res.ok) throw new Error('Failed to fetch generated image');
      const buffer = await res.arrayBuffer();
      const base64 = Buffer.from(buffer).toString('base64');
      const media = new MessageMedia('image/jpeg', base64, 'imagine.jpg');
      
      const captionText = `🎨 *"${prompt}"*\n\nGenerated automatically via Pollinations AI.`;
      const sentMsg = await client.sendMessage(canonicalId, media, { caption: captionText });

      // Save to dashboard logs
      const history = chatLogsByContact.get(canonicalId) || [];
      const msgData = {
        id: sentMsg.id._serialized,
        timestamp: new Date().toLocaleTimeString(),
        sender: 'bot',
        text: captionText,
        mediaUrl: `/media/generated_${Date.now()}.jpg`, // placeholder representation for dashboard
        mimetype: 'image/jpeg',
        filename: 'generated_image.jpg'
      };
      history.push(msgData);
      chatLogsByContact.set(canonicalId, history);
      Database.saveMessage(DEFAULT_USER_ID, canonicalId, msgData);
      console.log(`[OUTGOING] Delivered generated image to ${canonicalId}`);
    } catch (err) {
      console.error('[AUTO-SWITCHER IMAGE ERROR]:', err.message);
      await msg.reply('❌ *Failed to generate image automatically. Please try again.*');
    }
    return;
  }

  if (reply.startsWith('__VIDEO__:')) {
    const prompt = reply.substring(10).trim();
    console.log(`[AUTO-SWITCHER] Detected VIDEO generation request. Prompt: "${prompt}"`);
    try {
      await msg.reply('🎥 *Video generation ke liye base frame/image generate kar raha hoon...*');
      const imageUrl = `https://image.pollinations.ai/p/${encodeURIComponent(prompt)}?width=1024&height=1024&nologo=true`;
      const res = await fetch(imageUrl);
      if (!res.ok) throw new Error('Failed to fetch generated image');
      const buffer = await res.arrayBuffer();
      const base64 = Buffer.from(buffer).toString('base64');
      const media = new MessageMedia('image/jpeg', base64, 'video_frame.jpg');

      const videoHelp = `🎥 *AI Video Assistant (Base Frame Generated)* 🎬\n\n` +
        `Maine aapki video request ke liye ye base image/frame generate kar di hai.\n\n` +
        `👉 *Prompt*: "${prompt}"\n\n` +
        `Aap is photo ko download karke niche di gayi free websites par upload karein (Image-to-Video feature) aur use video animation me convert kar lein:\n\n` +
        `1️⃣ *PixVerse* — [app.pixverse.ai](https://app.pixverse.ai) (50-60 free daily videos)\n` +
        `2️⃣ *Leonardo AI* — [leonardo.ai](https://leonardo.ai) (150 free tokens)\n` +
        `3️⃣ *Runway ML* — [runwayml.com](https://runwayml.com/)\n\n` +
        `🤖 _Gurpreet's AI Assistant_`;

      const sentMsg = await client.sendMessage(canonicalId, media, { caption: videoHelp });

      // Save to dashboard logs
      const history = chatLogsByContact.get(canonicalId) || [];
      const msgData = {
        id: sentMsg.id._serialized,
        timestamp: new Date().toLocaleTimeString(),
        sender: 'bot',
        text: videoHelp,
        mediaUrl: `/media/generated_${Date.now()}.jpg`,
        mimetype: 'image/jpeg',
        filename: 'video_frame.jpg'
      };
      history.push(msgData);
      chatLogsByContact.set(canonicalId, history);
      Database.saveMessage(DEFAULT_USER_ID, canonicalId, msgData);
      console.log(`[OUTGOING] Delivered video base frame to ${canonicalId}`);
    } catch (err) {
      console.error('[AUTO-SWITCHER VIDEO ERROR]:', err.message);
      await msg.reply('❌ *Failed to process video prompt. Please try again.*');
    }
    return;
  }

  // Regular chat text reply or voice reply
  const isIncomingVoice = msg.type === 'audio' || msg.type === 'ptt';
  
  if (isIncomingVoice) {
    try {
      console.log(`[TTS] Converting reply to speech for ${canonicalId} (Using Edge Neural Voice)...`);
      // Clean reply from formatting symbols
      const cleanReply = reply.replace(/[\*#_]/g, '').substring(0, 200);
      
      const tts = new EdgeTTS();
      await tts.synthesize(cleanReply, 'hi-IN-MadhurNeural');
      
      const tempMp3Prefix = path.join('./media_cache', `temp_${Date.now()}`);
      const savedMp3Path = await tts.toFile(tempMp3Prefix);

      const filename = `voice_reply_${Date.now()}.ogg`;
      const filePath = path.join('./media_cache', filename);
      
      // Convert MP3 to OGG Opus container for WhatsApp compatibility
      await convertToOggOpus(savedMp3Path, filePath);

      const oggBase64 = await fs.readFile(filePath).then(b => b.toString('base64'));
      const media = new MessageMedia('audio/ogg; codecs=opus', oggBase64, 'reply.ogg');
      const sentMsg = await client.sendMessage(canonicalId, media, { sendAudioAsVoice: true });

      // Clean up temporary MP3
      await fs.unlink(savedMp3Path).catch(() => {});
      
      const history = chatLogsByContact.get(canonicalId) || [];
      const msgData = {
        id: sentMsg.id._serialized,
        timestamp: new Date().toLocaleTimeString(),
        sender: 'bot',
        text: `🎤 [Voice Note]: "${reply}"`,
        mediaUrl: `/media/${filename}`,
        mimetype: 'audio/ogg',
        filename: 'reply.ogg'
      };
      history.push(msgData);
      chatLogsByContact.set(canonicalId, history);
      Database.saveMessage(DEFAULT_USER_ID, canonicalId, msgData);
      console.log(`[OUTGOING] Delivered voice note reply to ${canonicalId}`);
      return;
    } catch (err) {
      console.error('[TTS ERROR] Failed to send voice note, falling back to text:', err.message);
    }
  }

  const finalReply = reply + "\n\n🤖 _Gurpreet's AI Assistant_";
  const sentMsg = await msg.reply(finalReply);
  
  // Log bot's reply to dashboard logs
  const history = chatLogsByContact.get(canonicalId) || [];
  const msgData = {
    id: sentMsg.id._serialized,
    timestamp: new Date().toLocaleTimeString(),
    sender: 'bot',
    text: finalReply,
    mediaUrl: null,
    mimetype: null,
    filename: null
  };
  history.push(msgData);
  chatLogsByContact.set(canonicalId, history);
  Database.saveMessage(DEFAULT_USER_ID, canonicalId, msgData);
  console.log(`[OUTGOING] To: ${canonicalId} | Reply: "${finalReply.replace(/\n/g, ' ')}"`);
}

// Event: Message received (incoming messages from other users)
client.on('message', async (msg) => {
  try {
    // 1. Ignore group chats, newsletters, and broadcast channels
    if (msg.from.endsWith('@g.us') || msg.from.endsWith('@newsletter') || msg.from.endsWith('@broadcast') || msg.isStatus) {
      return;
    }

    const messageText = msg.body ? msg.body.trim() : '';
    // If there is no message text and no media, ignore it
    if (!messageText && !msg.hasMedia) return;

    // Resolve contact details name & profile pic and JID normalization
    let displayName = msg.from.split('@')[0];
    let profilePic = null;
    let canonicalId = msg.from;
    try {
      const contact = await msg.getContact();
      canonicalId = contact.number ? `${contact.number}@c.us` : msg.from;
      displayName = contact.name || contact.pushname || contact.number || displayName;
      profilePic = await client.getProfilePicUrl(msg.from);
    } catch (e) {
      console.error('[ERROR] Failed to get contact details:', e.message);
    }
    contactNames.set(canonicalId, displayName);
    contactProfilePics.set(canonicalId, profilePic || '');

    // 2. Admin command to clear chat memory (responds immediately)
    if (messageText.toLowerCase() === '!reset') {
      // Clear any pending timeouts for this user
      if (pendingReplies.has(canonicalId)) {
        clearTimeout(pendingReplies.get(canonicalId));
        pendingReplies.delete(canonicalId);
      }
      clearHistory(canonicalId);
      chatLogsByContact.delete(canonicalId);
      await msg.reply('✨ *Your chat history has been reset.* How can I help you today?');
      console.log(`[SYSTEM] Reset chat history for ${canonicalId}`);
      return;
    }

    // 3. Imagine Command to generate AI images (runs immediately)
    if (messageText.toLowerCase().startsWith('!imagine ')) {
      const prompt = messageText.substring(9).trim();
      if (!prompt) {
        await msg.reply('❌ Please provide a prompt! Example: `!imagine a futuristic city`');
        return;
      }

      await msg.reply('🎨 *Generating your image using Pollinations AI... Please wait.*');
      try {
        const imageUrl = `https://image.pollinations.ai/p/${encodeURIComponent(prompt)}?width=1024&height=1024&nologo=true`;
        const res = await fetch(imageUrl);
        if (!res.ok) throw new Error('Failed to fetch generated image');
        const buffer = await res.arrayBuffer();
        const base64 = Buffer.from(buffer).toString('base64');
        const media = new MessageMedia('image/jpeg', base64, 'imagine.jpg');
        await client.sendMessage(msg.from, media, { caption: `🎨 *"${prompt}"* generated by AI` });
        console.log(`[SYSTEM] Image generated successfully for ${msg.from} with prompt: "${prompt}"`);
      } catch (err) {
        console.error('[IMAGINE ERROR]:', err.message);
        await msg.reply('❌ *Failed to generate image. Please try again.*');
      }
      return;
    }

    // 4. Video Command to list and guide on free video generation (runs immediately)
    if (messageText.toLowerCase().startsWith('!video')) {
      const videoHelp = `🎥 *Free AI Video Generation Guide & Tools* 🎬\n\n` +
        `WhatsApp me real-time video generation directly limit aur latency ki wajah se slow hoti hai. Par aap niche diye gaye *properly working free platforms* par high-quality videos generate kar sakte hain:\n\n` +
        `1️⃣ *PixVerse* — [app.pixverse.ai](https://app.pixverse.ai)\n` +
        `👉 *Benefits*: Daily 50-60 video generations bilkul free (Text-to-Video & Image-to-Video).\n\n` +
        `2️⃣ *Leonardo AI* — [leonardo.ai](https://leonardo.ai)\n` +
        `👉 *Benefits*: Daily 150 free tokens. Motion effects aur cinematic movement animations ke liye best hai.\n\n` +
        `3️⃣ *Runway ML* — [runwayml.com](https://runwayml.com/)\n` +
        `👉 *Benefits*: Industry standard high quality Gen-2/Gen-3 models (lifetime trial credits).\n\n` +
        `💡 *Pro Tip*: Aap pehle is bot me *!imagine <prompt>* use karke image generate karein, fir use download karke *PixVerse* ya *Leonardo* par upload karke 3D animation video me convert kar lein!`;
      
      await msg.reply(videoHelp);
      return;
    }

    console.log(`[INCOMING] From: ${displayName} (${msg.from}) | Msg: "${messageText}" | HasMedia: ${msg.hasMedia}`);

    let finalMessageText = messageText;

    // Download and save media if present
    let mediaData = null;
    if (msg.hasMedia) {
      mediaData = await saveMessageMedia(msg);
      
      // If it is a voice message, transcribe it using Gemini
      if (msg.type === 'audio' || msg.type === 'ptt') {
        try {
          console.log(`[WHATSAPP] Transcribing voice note from ${displayName}...`);
          const base64Audio = await msg.downloadMedia().then(m => m.data);
          const transcription = await transcribeAudio(base64Audio, msg.mime || 'audio/ogg');
          if (transcription) {
            console.log(`[WHATSAPP] Transcription result: "${transcription}"`);
            finalMessageText = `🎤 [Voice Message]: "${transcription}"`;
          } else {
            finalMessageText = `🎤 [Voice Message] (Transcription empty)`;
          }
        } catch (transcribeErr) {
          console.error('[WHATSAPP] Transcription failed:', transcribeErr.message);
          finalMessageText = `🎤 [Voice Message]`;
        }
      }
    }

    // Log incoming message to dashboard UI and Database
    const chatHistory = chatLogsByContact.get(canonicalId) || [];
    const incomingMsgData = {
      id: msg.id._serialized,
      timestamp: new Date().toLocaleTimeString(),
      sender: 'user',
      text: finalMessageText,
      mediaUrl: mediaData ? mediaData.mediaUrl : null,
      mimetype: mediaData ? mediaData.mimetype : null,
      filename: mediaData ? mediaData.filename : null
    };
    chatHistory.push(incomingMsgData);
    chatLogsByContact.set(canonicalId, chatHistory);
    Database.saveMessage(DEFAULT_USER_ID, canonicalId, incomingMsgData);
    Database.saveContact(DEFAULT_USER_ID, canonicalId, displayName, profilePic || '');

    // Add to AI history immediately to preserve media context!
    addMessage(canonicalId, 'user', finalMessageText, mediaData);

    // 5. Clear any existing pending reply timer for this sender
    if (pendingReplies.has(canonicalId)) {
      clearTimeout(pendingReplies.get(canonicalId));
      pendingReplies.delete(canonicalId);
    }

    // 6. Send AI reply using Smart Timing Engine
    if (messageText || msg.hasMedia) {
      const timing = getSmartDelay(messageText);
      console.log(`[TIMING-ENGINE] Decision for ${displayName} (${canonicalId}): Delay ${Math.round(timing.delayMs / 1000)}s | Reason: "${timing.reason}"`);
      
      const timeoutId = setTimeout(async () => {
        try {
          pendingReplies.delete(canonicalId);
          
          // Perform one final check before sending (Is the user active or did they manually reply?)
          // Since we delete from pendingReplies when manual reply happens, 
          // we just need to verify that we are still supposed to reply.
          console.log(`[TIMING-ENGINE] Final check passed for ${canonicalId}. Delivering AI reply...`);
          const reply = await generateReply(canonicalId, messageText, mediaData);
          await handleAiReply(msg, reply, messageText);
        } catch (error) {
          console.error('[ERROR] Error sending smart timed AI reply:', error);
        }
      }, timing.delayMs);

      pendingReplies.set(canonicalId, timeoutId);
    }

  } catch (error) {
    console.error('[ERROR] Error processing message:', error);
  }
});

// Event: Message created (covers both sent and received messages)
// Used to detect when the bot owner (you) manually replies from your phone
client.on('message_create', async (msg) => {
  console.log(`[DEBUG] Message Event: from="${msg.from}" | to="${msg.to}" | body="${msg.body || ''}"`);
  
  // Track messages sent manually by the owner from their phone
  if (msg.fromMe && (msg.to.endsWith('@c.us') || msg.to.endsWith('@lid'))) {
    const rawTo = msg.to;
    let canonicalId = rawTo;
    
    // Resolve contact details name & profile pic for outgoing chat list display
    let displayName = rawTo.split('@')[0];
    let profilePic = null;
    try {
      const contact = await client.getContactById(rawTo);
      canonicalId = contact.number ? `${contact.number}@c.us` : rawTo;
      displayName = contact.name || contact.pushname || contact.number || displayName;
      profilePic = await client.getProfilePicUrl(rawTo);
    } catch (e) {
      console.error('[ERROR] Failed to get contact details in message_create:', e.message);
    }
    contactNames.set(canonicalId, displayName);
    contactProfilePics.set(canonicalId, profilePic || '');

    // Clear any pending AI replies
    if (pendingReplies.has(canonicalId)) {
      clearTimeout(pendingReplies.get(canonicalId));
      pendingReplies.delete(canonicalId);
      console.log(`[CANCELLED] Cancelled AI reply for ${canonicalId} because you replied manually.`);
    }

    // Download and save media if present
    let mediaData = null;
    if (msg.hasMedia) {
      mediaData = await saveMessageMedia(msg);
    }

    // Add manually sent message to dashboard chat history (preventing duplicates)
    const chatHistory = chatLogsByContact.get(canonicalId) || [];
    const isDuplicate = chatHistory.length > 0 && 
                        chatHistory[chatHistory.length - 1].sender === 'owner' && 
                        chatHistory[chatHistory.length - 1].text === msg.body &&
                        chatHistory[chatHistory.length - 1].mediaUrl === (mediaData ? mediaData.mediaUrl : null);
                        
    if (!isDuplicate && (msg.body || msg.hasMedia)) {
      chatHistory.push({
        id: msg.id._serialized,
        timestamp: new Date().toLocaleTimeString(),
        sender: 'owner',
        text: msg.body || '',
        mediaUrl: mediaData ? mediaData.mediaUrl : null,
        mimetype: mediaData ? mediaData.mimetype : null,
        filename: mediaData ? mediaData.filename : null
      });
      chatLogsByContact.set(canonicalId, chatHistory);
    }
  }
});

// Event: Chat read (when owner reads a chat on their phone)
client.on('chat_read', async (chat) => {
  try {
    const contact = await chat.getContact();
    const canonicalId = contact.number ? `${contact.number}@c.us` : chat.id._serialized;
    if (pendingReplies.has(canonicalId)) {
      clearTimeout(pendingReplies.get(canonicalId));
      pendingReplies.delete(canonicalId);
      console.log(`[CANCELLED] Cancelled AI reply for ${canonicalId} because the chat was marked as read (Owner Active).`);
    }
  } catch (e) {
    console.error('[ERROR] Failed to get contact details in chat_read:', e.message);
  }
});

// Event: Call received
client.on('incoming_call', async (call) => {
  try {
    const ownerStatus = (config.assistant.status || '').toLowerCase();
    const busyKeywords = ['busy', 'offline', 'meeting', 'dnd', 'sleep', 'unavailable', 'working'];
    const isBusy = busyKeywords.some(keyword => ownerStatus.includes(keyword));

    if (isBusy) {
      console.log(`[CALL] Incoming call from ${call.from} rejected because owner is BUSY ("${config.assistant.status}").`);
      await call.reject();
      
      const alertMsg = `📞 *Missed Call Alert*\n\nHello! I am Gurpreet's AI Assistant. Gurpreet is currently: *"${config.assistant.status}"*.\n\nHe cannot pick up voice/video calls right now. Please drop a text message or send a voice note, and I will assist you!`;
      await client.sendMessage(call.from, alertMsg);
    } else {
      console.log(`[CALL] Incoming call from ${call.from} allowed to ring (Owner is not busy).`);
    }
  } catch (err) {
    console.error('[ERROR] Error handling incoming call:', err.message);
  }
});

// Event: Authentication failure
client.on('auth_failure', (msg) => {
  whatsappStatus = 'disconnected';
  console.error('[WHATSAPP] Authentication failure:', msg);
});

// Event: Client disconnected
client.on('disconnected', (reason) => {
  whatsappStatus = 'disconnected';
  console.log('[WHATSAPP] Client was disconnected:', reason);
});

client.initialize();
