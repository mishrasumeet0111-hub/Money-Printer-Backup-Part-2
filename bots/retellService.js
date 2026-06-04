'use strict';
const axios = require('axios');

const BASE = 'https://api.retellai.com/v2';

function headers(apiKey) {
  return { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
}

async function createCall(apiKey, { toNumber, fromNumber, agentId, metadata = {} }) {
  const { data } = await axios.post(`${BASE}/create-phone-call`, {
    to_number:   toNumber,
    from_number: fromNumber,
    agent_id:    agentId,
    metadata,
  }, { headers: headers(apiKey) });
  return { ok: true, callId: data.call_id, status: data.call_status };
}

async function listCalls(apiKey, limit = 20) {
  const { data } = await axios.get(`${BASE}/list-calls?limit=${limit}`, { headers: headers(apiKey) });
  return { ok: true, calls: data.calls || data };
}

async function getCall(apiKey, callId) {
  const { data } = await axios.get(`${BASE}/get-call/${callId}`, { headers: headers(apiKey) });
  return { ok: true, call: data };
}

async function listAgents(apiKey) {
  const { data } = await axios.get(`${BASE}/list-agents`, { headers: headers(apiKey) });
  return { ok: true, agents: data };
}

module.exports = { createCall, listCalls, getCall, listAgents };
