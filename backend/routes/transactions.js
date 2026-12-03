const express = require('express');
const router = express.Router();
const pool = require('../db');
const auth = require('../middleware/auth');
const { explainFraud } = require('../services/aiExplainer');

// Address of the FastAPI ML service. Set ML_SERVICE_URL in Render (and in
// backend/.env if you want a different local address).
const ML_URL = process.env.ML_SERVICE_URL || 'http://localhost:8000';
const FLAG_THRESHOLD_PERCENT = 45;


// GET recent transactions for the logged-in user
router.get('/', auth, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 20, 100);
    const result = await pool.query(
      `SELECT 
        t.*,
        sa.account_number AS sender_account_number,
        sa.account_type   AS sender_account_type,
        ra.account_number AS receiver_account_number,
        ra.account_type   AS receiver_account_type,
        su.name           AS sender_name,
        ru.name           AS receiver_name
       FROM transactions t
       LEFT JOIN accounts sa ON sa.id = t.sender_account_id
       LEFT JOIN accounts ra ON ra.id = t.receiver_account_id
       LEFT JOIN users su    ON su.id = sa.user_id
       LEFT JOIN users ru    ON ru.id = ra.user_id
       WHERE sa.user_id = $1 OR ra.user_id = $1
       ORDER BY t.created_at DESC
       LIMIT $2`,
      [req.user.id, limit]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not fetch transactions' });
  }
});

// POST deposit money into an account
router.post('/deposit', auth, async (req, res) => {
  // Use ONE dedicated connection so BEGIN / UPDATE / INSERT / COMMIT
  // all run in the same database transaction.
  const client = await pool.connect();
  try {
    const { account_id, amount } = req.body;
    const depositAmount = Number(amount);
    if (!Number.isFinite(depositAmount) || depositAmount <= 0) {
      return res.status(400).json({ message: 'Enter a valid amount' });
    }

    const acc = await client.query(
      'SELECT id FROM accounts WHERE id = $1 AND user_id = $2',
      [account_id, req.user.id]
    );
    if (acc.rows.length === 0) {
      return res.status(404).json({ message: 'Account not found' });
    }

    await client.query('BEGIN');
    await client.query(
      'UPDATE accounts SET balance = balance + $1 WHERE id = $2',
      [depositAmount, account_id]
    );
    const txn = await client.query(
      `INSERT INTO transactions (receiver_account_id, amount, type, status)
       VALUES ($1, $2, 'deposit', 'completed') RETURNING *`,
      [account_id, depositAmount]
    );
    await client.query('COMMIT');
    res.status(201).json(txn.rows[0]);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* no open transaction */ }
    console.error(err);
    res.status(500).json({ message: 'Deposit failed' });
  } finally {
    client.release();
  }
});

// POST transfer money between accounts
router.post('/transfer', auth, async (req, res) => {
  const client = await pool.connect();
  try {
    const { from_account_id, to_account_number, amount, note } = req.body;
    const transferAmount = Number(amount);

    if (!from_account_id || !to_account_number || !Number.isFinite(transferAmount) || transferAmount <= 0) {
      return res.status(400).json({ message: 'Missing or invalid transfer details' });
    }

    // ---- Basic checks (no locks yet) ----
    const senderRes = await client.query(
      'SELECT * FROM accounts WHERE id = $1 AND user_id = $2',
      [from_account_id, req.user.id]
    );
    if (senderRes.rows.length === 0) {
      return res.status(404).json({ message: 'Sender account not found' });
    }
    const sender = senderRes.rows[0];

    if (sender.is_frozen) {
      return res.status(403).json({ message: 'This account is frozen and cannot send transfers' });
    }
    if (Number(sender.balance) < transferAmount) {
      return res.status(400).json({ message: 'Insufficient balance' });
    }

    const receiverRes = await client.query(
      'SELECT * FROM accounts WHERE account_number = $1',
      [to_account_number]
    );
    if (receiverRes.rows.length === 0) {
      return res.status(404).json({ message: 'Recipient account not found' });
    }
    const receiver = receiverRes.rows[0];

    if (receiver.id === sender.id) {
      return res.status(400).json({ message: 'Cannot transfer to the same account' });
    }

    // ---- Fraud scoring (done BEFORE the database transaction,
    //      so no row locks are held while waiting on the network) ----
    let riskScore = 0.05;
    let reasons = [];
    let isNewRecipient = false;
    let recentCount = 0;

    try {
      // Prior transfers from this sender to this recipient
      const priorRes = await client.query(
        `SELECT COUNT(*) FROM transactions
         WHERE sender_account_id = $1 AND receiver_account_id = $2`,
        [sender.id, receiver.id]
      );
      isNewRecipient = Number(priorRes.rows[0].count) === 0;

      // Transfers from this sender in the last hour
      const recentRes = await client.query(
        `SELECT COUNT(*) FROM transactions
         WHERE sender_account_id = $1 AND created_at > NOW() - INTERVAL '1 hour'`,
        [sender.id]
      );
      recentCount = Number(recentRes.rows[0].count);

      // Average transfer amount
      const avgRes = await client.query(
        `SELECT AVG(amount) AS avg_amount FROM transactions
         WHERE sender_account_id = $1 AND type = 'transfer'`,
        [sender.id]
      );
      const avgAmount = Number(avgRes.rows[0].avg_amount) || 0;

      // Call the ML microservice (give up after 5 seconds)
      const mlResponse = await fetch(`${ML_URL}/predict`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount: transferAmount,
          hour_of_day: new Date().getHours(),
          is_new_recipient: isNewRecipient,
          recent_transfer_count: recentCount,
          avg_transfer_amount: avgAmount,
        }),
        signal: AbortSignal.timeout(5000),
      });

      if (!mlResponse.ok) {
        throw new Error(`ML service returned status ${mlResponse.status}`);
      }
      const mlData = await mlResponse.json();
      riskScore = mlData.risk_score;
      reasons = mlData.reasons;
      console.log(`ML prediction: score=${riskScore}, flagged=${mlData.flagged}`);
    } catch (mlError) {
      console.error('ML service error - falling back to rules:', mlError.message);
      // Rule-based fallback. It can reach the flag threshold on its own.
      riskScore = 0.05;
      reasons = [];
      if (transferAmount > 100000) { riskScore += 0.30; reasons.push('transfer exceeds Rs 1,00,000'); }
      if (isNewRecipient)          { riskScore += 0.15; reasons.push('first transfer to this recipient'); }
      if (recentCount >= 3)        { riskScore += 0.10; reasons.push('multiple transfers in the last hour'); }
      riskScore = Math.min(riskScore, 0.97);
    }

    const flagged = Math.round(riskScore * 100) >= FLAG_THRESHOLD_PERCENT;

    // ---- AI explanation (also BEFORE the transaction: external API call) ----
    let aiExplanation = null;
    if (flagged) {
      console.log('Transfer flagged. Risk score:', riskScore, 'Reasons:', reasons);
      aiExplanation = await explainFraud({
        amount: transferAmount,
        riskScore,
        reasons,
        receiverName: receiver.account_number,
      });
    }

    // ---- Database transaction: lock both accounts, re-check, move money ----
    await client.query('BEGIN');

    // Lock both rows in id order (prevents double-spending and deadlocks)
    const lockRes = await client.query(
      'SELECT id, balance, is_frozen FROM accounts WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE',
      [[sender.id, receiver.id]]
    );
    const lockedSender = lockRes.rows.find((r) => r.id === sender.id);

    if (lockedSender.is_frozen) {
      await client.query('ROLLBACK');
      return res.status(403).json({ message: 'This account is frozen and cannot send transfers' });
    }
    if (Number(lockedSender.balance) < transferAmount) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'Insufficient balance' });
    }

    await client.query(
      'UPDATE accounts SET balance = balance - $1 WHERE id = $2',
      [transferAmount, sender.id]
    );
    await client.query(
      'UPDATE accounts SET balance = balance + $1 WHERE id = $2',
      [transferAmount, receiver.id]
    );

    const txnRes = await client.query(
      `INSERT INTO transactions
       (sender_account_id, receiver_account_id, amount, type, status, fraud_score, flagged, note)
       VALUES ($1, $2, $3, 'transfer', 'completed', $4, $5, $6)
       RETURNING *`,
      [sender.id, receiver.id, transferAmount, riskScore, flagged, note || null]
    );
    const transaction = txnRes.rows[0];

    if (flagged) {
      await client.query(
        `INSERT INTO fraud_flags (transaction_id, risk_score, reasons, ai_explanation)
         VALUES ($1, $2, $3, $4)`,
        [transaction.id, riskScore, reasons, aiExplanation]
      );
    }

    await client.query('COMMIT');

    res.status(201).json({
      transaction,
      flagged,
      risk_score: riskScore,
      reasons,
      ai_explanation: aiExplanation,
    });

  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* no open transaction */ }
    console.error(err);
    res.status(500).json({ message: 'Transfer failed. Please try again.' });
  } finally {
    client.release();
  }
});

module.exports = router;
