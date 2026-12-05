import { MongoClient, ObjectId } from 'mongodb';

const DEALS_COLLECTION = 'deals';

let cachedClient = null;

async function getDealsCollection() {
  const mongoUri = process.env.MONGODB_URI;
  const dbName = process.env.DB_NAME || 'diefuture';
  if (!cachedClient) {
    if (!mongoUri) {
      throw new Error('MONGODB_URI environment variable is not defined.');
    }
    cachedClient = new MongoClient(mongoUri);
    await cachedClient.connect();
  }
  return cachedClient.db(dbName).collection(DEALS_COLLECTION);
}

function normalizeDealPayload(body = {}) {
  const totalAmountEUR = Math.max(0, Number(body.totalAmountEUR) || 0);
  let status = String(body.status || 'paid').trim().toLowerCase();
  const allowedStatuses = ['paid', 'partial', 'pending', 'holding', 'visa_pending', 'cancelled'];
  if (!allowedStatuses.includes(status)) status = 'paid';

  let receivedAmountEUR = body.receivedAmountEUR !== undefined && body.receivedAmountEUR !== ''
    ? Math.max(0, Number(body.receivedAmountEUR) || 0)
    : (status === 'paid' ? totalAmountEUR : 0);

  if (status === 'paid' && receivedAmountEUR < totalAmountEUR) {
    receivedAmountEUR = totalAmountEUR;
  }
  if (status === 'cancelled') {
    receivedAmountEUR = Math.min(receivedAmountEUR, totalAmountEUR);
  }

  const pendingAmountEUR = status === 'cancelled'
    ? 0
    : Math.max(0, Math.round((totalAmountEUR - receivedAmountEUR) * 100) / 100);

  return {
    month: String(body.month || new Date().toISOString().slice(0, 7)).trim(),
    clientName: String(body.clientName || '').trim(),
    pax: Math.max(1, parseInt(body.pax, 10) || 1),
    city: String(body.city || '').trim(),
    partner: String(body.partner || '').trim(),
    agent: String(body.agent || 'Direct').trim() || 'Direct',
    agentSplitEUR: Math.max(0, Number(body.agentSplitEUR) || 0),
    totalAmountEUR,
    receivedAmountEUR,
    pendingAmountEUR,
    status,
    moveInDate: String(body.moveInDate || '').trim(),
    dueDate: String(body.dueDate || '').trim(),
    notes: String(body.notes || '').trim(),
    zohoSynced: Boolean(body.zohoSynced)
  };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Credentials', true);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version'
  );

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  try {
    const col = await getDealsCollection();

    // GET /api/deals
    if (req.method === 'GET') {
      const { month, status, agent } = req.query || {};
      const filter = {};
      if (month && month !== 'all') filter.month = String(month);
      if (status && status !== 'all') filter.status = String(status);
      if (agent && agent !== 'all') filter.agent = { $regex: new RegExp(`^${String(agent).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') };

      const deals = await col.find(filter).sort({ month: -1, createdAt: -1 }).toArray();
      return res.status(200).json({ count: deals.length, deals });
    }

    // POST /api/deals (Create single deal)
    if (req.method === 'POST') {
      const normalized = normalizeDealPayload(req.body || {});
      if (!normalized.clientName) {
        return res.status(400).json({ error: 'Client / deal name is required.' });
      }

      const doc = {
        dealCode: `DF-DEAL-${Date.now().toString(36).toUpperCase()}`,
        ...normalized,
        source: 'manual',
        createdAt: new Date(),
        updatedAt: new Date()
      };

      const result = await col.insertOne(doc);
      return res.status(201).json({ success: true, deal: { ...doc, _id: result.insertedId } });
    }

    // PATCH /api/deals or /api/deals/:id
    if (req.method === 'PATCH') {
      // Bulk Zoho sync toggle: { action: 'bulk_zoho', ids: [...], zohoSynced: true }
      if (req.body && req.body.action === 'bulk_zoho') {
        const rawIds = Array.isArray(req.body.ids) ? req.body.ids : [];
        const validIds = rawIds.filter(id => ObjectId.isValid(id)).map(id => new ObjectId(id));
        if (validIds.length === 0) {
          return res.status(400).json({ error: 'At least one valid deal id is required.' });
        }
        const zohoSynced = req.body.zohoSynced !== undefined ? Boolean(req.body.zohoSynced) : true;
        const result = await col.updateMany(
          { _id: { $in: validIds } },
          { $set: { zohoSynced, updatedAt: new Date() } }
        );
        return res.status(200).json({
          success: true,
          matched: result.matchedCount,
          updated: result.modifiedCount,
          zohoSynced
        });
      }

      const targetId = req.query?.id || req.body?.id;
      if (!targetId || !ObjectId.isValid(targetId)) {
        return res.status(400).json({ error: 'Valid deal id is required.' });
      }

      const existing = await col.findOne({ _id: new ObjectId(targetId) });
      if (!existing) {
        return res.status(404).json({ error: 'Deal not found.' });
      }

      const merged = {
        ...existing,
        ...req.body
      };

      // Quick status flip helper: if caller only flipped status to 'paid' without sending receivedAmountEUR
      if (req.body.status === 'paid' && req.body.receivedAmountEUR === undefined) {
        merged.receivedAmountEUR = Number(merged.totalAmountEUR) || 0;
      }

      const normalized = normalizeDealPayload(merged);
      const updateDoc = {
        ...normalized,
        updatedAt: new Date()
      };

      await col.updateOne({ _id: new ObjectId(targetId) }, { $set: updateDoc });
      const updated = await col.findOne({ _id: new ObjectId(targetId) });
      return res.status(200).json({ success: true, deal: updated });
    }

    // DELETE /api/deals?id=... or /api/deals/:id
    if (req.method === 'DELETE') {
      const targetId = req.query?.id || req.body?.id;
      if (!targetId || !ObjectId.isValid(targetId)) {
        return res.status(400).json({ error: 'Valid deal id is required.' });
      }

      const result = await col.deleteOne({ _id: new ObjectId(targetId) });
      return res.status(200).json({ success: true, deleted: result.deletedCount });
    }

    return res.status(405).json({ error: 'Method not allowed.' });
  } catch (error) {
    console.error('API Deals Error:', error);
    return res.status(500).json({ error: 'Database error', details: error.message });
  }
}
