import sqlite3 from 'sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Initialize database
const dbPath = path.join(__dirname, 'database.sqlite');
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) {
    console.error('[DATABASE] Connection error:', err.message);
  } else {
    console.log('[DATABASE] Connected to SQLite storage');
    initDb();
  }
});

function initDb() {
  db.serialize(() => {
    // Users Table (Auth & Identity)
    db.run(`CREATE TABLE IF NOT EXISTS users (
      internalId TEXT PRIMARY KEY,
      googleId TEXT UNIQUE,
      name TEXT,
      email TEXT UNIQUE,
      profilePic TEXT,
      createdAt INTEGER,
      lastLogin INTEGER,
      timeZone TEXT,
      language TEXT
    )`);

    // Sessions Table (Handled by connect-sqlite3 usually, but good to have explicit if needed)
    db.run(`CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY,
      sess TEXT,
      expire INTEGER
    )`);

    // Connected Accounts (WhatsApp Sessions per user)
    db.run(`CREATE TABLE IF NOT EXISTS connected_accounts (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      provider TEXT NOT NULL,
      providerId TEXT,
      status TEXT,
      createdAt INTEGER
    )`);

    // User Preferences
    db.run(`CREATE TABLE IF NOT EXISTS user_preferences (
      userId TEXT PRIMARY KEY,
      theme TEXT,
      notificationsEnabled INTEGER,
      autoAiReply INTEGER
    )`);

    // Auth Logs
    db.run(`CREATE TABLE IF NOT EXISTS auth_logs (
      id TEXT PRIMARY KEY,
      userId TEXT,
      action TEXT,
      ipAddress TEXT,
      timestamp INTEGER
    )`);

    // Contacts / Chats Table
    db.run(`CREATE TABLE IF NOT EXISTS contacts (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      contactId TEXT NOT NULL,
      name TEXT,
      profilePic TEXT
    )`);

    // Messages Table (Persistent Chat Logs)
    db.run(`CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      contactId TEXT NOT NULL,
      sender TEXT NOT NULL,
      text TEXT,
      mediaUrl TEXT,
      mimetype TEXT,
      filename TEXT,
      timestamp TEXT NOT NULL,
      createdAt INTEGER NOT NULL
    )`);

    // Notes Table (AI Summaries and Manual Notes)
    db.run(`CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      contactId TEXT NOT NULL,
      aiSummary TEXT,
      manualNotes TEXT,
      updatedAt INTEGER NOT NULL
    )`);

    // Index to speed up fetching history by contact
    db.run(`CREATE INDEX IF NOT EXISTS idx_messages_contactId ON messages(contactId)`);
  });
}

// Wrapper to use Promises with sqlite3
function runAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function getAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

function allAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

// Exportable Database functions
export const Database = {
  // User Methods
  async getUser(internalId) {
    return await getAsync(`SELECT * FROM users WHERE internalId = ?`, [internalId]);
  },

  async getUserByGoogleId(googleId) {
    return await getAsync(`SELECT * FROM users WHERE googleId = ?`, [googleId]);
  },

  async createUser(googleProfile) {
    // Generate AI-00000X internal ID
    const countRow = await getAsync(`SELECT COUNT(*) as count FROM users`);
    const count = (countRow.count || 0) + 1;
    const internalId = `AI-${String(count).padStart(6, '0')}`;

    const { id: googleId, displayName: name, emails, photos } = googleProfile;
    const email = emails?.[0]?.value || null;
    const profilePic = photos?.[0]?.value || null;
    const createdAt = Date.now();

    await runAsync(
      `INSERT INTO users (internalId, googleId, name, email, profilePic, createdAt, lastLogin) 
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [internalId, googleId, name, email, profilePic, createdAt, createdAt]
    );

    return await this.getUser(internalId);
  },

  async updateLastLogin(internalId) {
    await runAsync(`UPDATE users SET lastLogin = ? WHERE internalId = ?`, [Date.now(), internalId]);
  },

  // Contact Methods
  async saveContact(userId, contactId, name, profilePic) {
    const id = `${userId}_${contactId}`;
    await runAsync(
      `INSERT INTO contacts (id, userId, contactId, name, profilePic) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, profilePic=excluded.profilePic`,
      [id, userId, contactId, name, profilePic]
    );
  },

  async getAllContacts(userId) {
    return await allAsync(`SELECT * FROM contacts WHERE userId = ?`, [userId]);
  },

  async saveMessage(userId, contactId, msg) {
    const id = `${userId}_${msg.id}`;
    await runAsync(
      `INSERT OR IGNORE INTO messages (id, userId, contactId, sender, text, mediaUrl, mimetype, filename, timestamp, createdAt) 
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, userId, contactId, msg.sender, msg.text || '', msg.mediaUrl || null, msg.mimetype || null, msg.filename || null, msg.timestamp, Date.now()]
    );
  },

  async getChatHistory(userId, contactId, limit = 50) {
    return await allAsync(
      `SELECT * FROM messages WHERE userId = ? AND contactId = ? ORDER BY createdAt ASC LIMIT ?`,
      [userId, contactId, limit]
    );
  },

  async deleteMessage(messageId) {
    await runAsync(`DELETE FROM messages WHERE id = ?`, [messageId]);
  },

  async updateMessageText(messageId, newText) {
    await runAsync(`UPDATE messages SET text = ? WHERE id = ?`, [newText, messageId]);
  },

  async getNotes(userId, contactId) {
    const id = `${userId}_${contactId}`;
    return await getAsync(`SELECT * FROM notes WHERE id = ?`, [id]);
  },

  async saveManualNotes(userId, contactId, manualNotes) {
    const id = `${userId}_${contactId}`;
    await runAsync(
      `INSERT INTO notes (id, userId, contactId, manualNotes, updatedAt) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET manualNotes=excluded.manualNotes, updatedAt=excluded.updatedAt`,
      [id, userId, contactId, manualNotes, Date.now()]
    );
  },

  async saveAiSummary(userId, contactId, aiSummary) {
    const id = `${userId}_${contactId}`;
    await runAsync(
      `INSERT INTO notes (id, userId, contactId, aiSummary, updatedAt) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET aiSummary=excluded.aiSummary, updatedAt=excluded.updatedAt`,
      [id, userId, contactId, aiSummary, Date.now()]
    );
  }
};
