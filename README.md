# WhatsApp AI Customer Support Assistant 🤖💬

This repository contains a context-aware AI Customer Support Assistant designed specifically for WhatsApp. It simulates a WhatsApp Web client using `whatsapp-web.js` (no Meta Business Account required) and uses Google's latest Gemini API (`gemini-2.5-flash`) via the official `@google/genai` SDK to handle conversation logic.

The bot strictly answers questions based on a verified knowledge base (FAQs) defined in `config.js`, falls back gracefully to a human when inquiries go out-of-scope, and formats responses optimized for mobile/WhatsApp screens.

---

## Features

- **Personal Account Integration**: Uses `whatsapp-web.js` to log in via scanning a QR code with your standard WhatsApp app.
- **Context-Aware Memory**: Remembers the context of the last few exchanges, preventing repetitive greetings and maintaining conversational flow.
- **Strict Guardrails**: Answers queries ONLY based on the FAQs list. If a question falls out of scope, it responds with: *"Let me get a team member to look into this for you."*
- **WhatsApp Optimized Formatting**: 
  - Restricts responses to 2-3 short, readable sentences.
  - Automatically emphasizes key terms using bold formatting (`*word*`).
  - Lists items using bullet points.
  - Avoids markdown headers (like `#` or `##`), which do not render correctly on WhatsApp.
- **Session Persistence**: Saves authentication states locally so you only need to scan the QR code once.
- **Admin Control**: Send `!reset` in any chat to wipe the AI session memory for that user.
- **Status Dashboard**: Runs an Express web server on port 3000 to display server and connection health status.

---

## Getting Started

### 1. Prerequisites

Make sure you have [Node.js](https://nodejs.org/) installed (v18 or higher recommended).

### 2. Installation

Install all required NPM packages:

```bash
npm install
```

### 3. Setup Environment Variables

1. Copy `.env.example` to `.env`:
   ```bash
   copy .env.example .env
   ```
2. Get a free Gemini API Key from [Google AI Studio](https://aistudio.google.com/).
3. Open your `.env` file and replace the placeholder with your API key:
   ```env
   GEMINI_API_KEY=your_actual_api_key_here
   ```

### 4. Customize FAQs & Business Data

Open `config.js` and modify:
- Business name, hours, services, and FAQ questions & answers.
- Base assistant guidelines or instructions if you want to tweak its personality.

---

## Running the Application

Start the server:

```bash
npm start
```

### Authentication Walkthrough:
1. When you start the application, it will initialize the client and start the Express server.
2. Open your web browser and navigate to **`http://localhost:3000`**.
3. A clean, high-quality **QR code** will be displayed on the page.
4. Open **WhatsApp** on your mobile phone.
5. Tap **Settings / Linked Devices** -> **Link a Device** and scan the QR code shown in your browser.
6. Once successfully linked, the web page will automatically refresh to show: *🎉 Bot is successfully linked and active!*

---

## Admin Commands

- Send `!reset` inside a chat to clear that specific user's chat history/memory. This is useful for testing conversation flows from the beginning.
