'use strict';
const nodemailer = require('nodemailer');

function buildTransport(cfg) {
  return nodemailer.createTransport({
    host: cfg.host,
    port: parseInt(cfg.port) || 587,
    secure: parseInt(cfg.port) === 465,
    auth: { user: cfg.user, pass: cfg.pass },
    tls: { rejectUnauthorized: false },
  });
}

async function sendMail(cfg, { to, subject, text, html }) {
  if (!cfg.host || !cfg.user || !cfg.pass) throw new Error('SMTP not configured');
  const transport = buildTransport(cfg);
  const info = await transport.sendMail({
    from: `"Money Printer" <${cfg.user}>`,
    to,
    subject,
    text,
    html: html || `<pre style="font-family:sans-serif;font-size:13px;line-height:1.5">${text}</pre>`,
  });
  return { ok: true, messageId: info.messageId };
}

async function sendAlert(cfg, message) {
  return sendMail(cfg, {
    to: cfg.alertTo || cfg.user,
    subject: '[Money Printer] Alert',
    text: message,
  });
}

module.exports = { sendMail, sendAlert };
