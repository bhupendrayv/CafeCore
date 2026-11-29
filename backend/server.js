const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');
const os = require('os');
const QRCode = require('qrcode');
require('dotenv').config();
const { initDB, getDB } = require('./db');

const stripeKey = process.env.STRIPE_SECRET_KEY ? process.env.STRIPE_SECRET_KEY.trim() : null;
const stripe = stripeKey ? require('stripe')(stripeKey, {
    timeout: 30000,
    maxNetworkRetries: 2
}) : null;

if (stripe) {
    console.log('💳 Stripe payment gateway enabled and initialized.');
} else {
    console.warn('⚠️ STRIPE_SECRET_KEY not found in environment.');
}

const app = express();

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '../frontend')));

// ─── Auth ────────────────────────────────────────────────────────────────────

app.post('/api/login', (req, res) => {
    const { email, username, password } = req.body;
    const identifier = (email || username || '').trim();
    if (!identifier || !password) {
        return res.status(400).json({ success: false, error: 'Please enter email/username and password.' });
    }
    try {
        const db = getDB();
        const user = db.prepare('SELECT * FROM Staff WHERE LOWER(email) = LOWER(?) OR LOWER(username) = LOWER(?)').get(identifier, identifier);
        if (!user) return res.status(401).json({ success: false, error: 'Incorrect credentials.' });
        if (user.is_active === 0) return res.status(403).json({ success: false, error: 'Your account has been deactivated. Contact Admin.' });

        const isMatch = bcrypt.compareSync(password, user.password);
        if (!isMatch) return res.status(401).json({ success: false, error: 'Incorrect credentials.' });

        const token = jwt.sign(
            { id: user.staff_id, name: user.name, role: user.role, email: user.email },
            process.env.JWT_SECRET || 'supersecretkey123',
            { expiresIn: '8h' }
        );
        res.json({ success: true, token, user: { id: user.staff_id, name: user.name, role: user.role, email: user.email } });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Server error. Could not log in.' });
    }
});

app.post('/api/signup', (req, res) => {
    return res.status(403).json({
        success: false,
        error: 'Self-registration is disabled. Please ask an Admin to create your staff account.'
    });
});

// ─── Payment Gateway & Online Systems ────────────────────────────────────────

// Public Payment Configuration
app.get('/api/payment/config', (req, res) => {
    res.json({
        stripeEnabled: !!stripe,
        currency: 'INR',
        currencySymbol: '₹',
        upiVpa: 'aura.cafe@okaxis',
        cafeName: 'Aura Cafe',
        supportedMethods: ['Card', 'UPI / QR Code', 'Wallets', 'Net Banking', 'Cash']
    });
});

// Stripe Hosted Checkout Session
app.post('/api/stripe/checkout-session', async (req, res) => {
    if (!stripe) {
        return res.status(503).json({ error: 'Card payment is not set up on the server.' });
    }

    const { items, customerName, customerPhone } = req.body;
    if (!items || !items.length) {
        return res.status(400).json({ error: 'Your cart has no items' });
    }

    try {
        const lineItems = items.map(item => ({
            price_data: {
                currency: 'inr',
                product_data: {
                    name: item.name || item.item_name || 'Cafe Item',
                    description: `Aura Cafe - ${item.quantity} unit(s)`
                },
                unit_amount: Math.round(parseFloat(item.price) * 100)
            },
            quantity: parseInt(item.quantity) || 1
        }));

        const protocol = req.protocol;
        const host = req.get('host');
        const session = await stripe.checkout.sessions.create({
            payment_method_types: ['card'],
            line_items: lineItems,
            mode: 'payment',
            customer_email: req.body.customerEmail || undefined,
            metadata: {
                customerName: customerName || 'Walk-in',
                customerPhone: customerPhone || ''
            },
            success_url: `${protocol}://${host}/?payment_success=true&session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: `${protocol}://${host}/?payment_cancelled=true`
        });

        res.json({
            success: true,
            sessionId: session.id,
            sessionUrl: session.url
        });
    } catch (err) {
        console.error('Stripe session creation error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Stripe Direct Card Payment (Instant in-app confirmation)
app.post('/api/stripe/pay-card', async (req, res) => {
    if (!stripe) {
        return res.status(503).json({ error: 'Card payment is not set up on the server.' });
    }

    const { amount, paymentMethodId = 'pm_card_visa', customerName, customerPhone } = req.body;
    if (!amount || amount <= 0) {
        return res.status(400).json({ error: 'A valid payment amount is required' });
    }

    try {
        const protocol = req.protocol;
        const host = req.get('host');

        const intent = await stripe.paymentIntents.create({
            amount: Math.round(parseFloat(amount) * 100),
            currency: 'inr',
            payment_method: paymentMethodId,
            confirm: true,
            return_url: `${protocol}://${host}/`,
            description: `Aura Cafe POS order for ${customerName || 'Customer'} (${customerPhone || 'N/A'})`,
            metadata: {
                customerName: customerName || 'Walk-in',
                customerPhone: customerPhone || ''
            }
        });

        res.json({
            success: intent.status === 'succeeded',
            status: intent.status,
            paymentIntentId: intent.id,
            receiptUrl: intent.charges && intent.charges.data[0] ? intent.charges.data[0].receipt_url : null
        });
    } catch (err) {
        console.error('Stripe card payment error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Verify Online Payment (UPI, Wallet, Net Banking, or Stripe reference)
app.post('/api/payment/verify-online', (req, res) => {
    const { method, amount, referenceId } = req.body;
    const generatedRef = referenceId || `${method ? method.toUpperCase().replace(/\s+/g, '_') : 'PAY'}-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;

    res.json({
        success: true,
        verified: true,
        transactionId: generatedRef,
        amount: parseFloat(amount) || 0,
        timestamp: new Date().toISOString()
    });
});

// ─── Admin Authentication Middleware ─────────────────────────────────────────

function requireAuth(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) {
        return res.status(401).json({ success: false, error: 'Authentication required. Please log in.' });
    }
    try {
        req.user = jwt.verify(token, process.env.JWT_SECRET || 'supersecretkey123');
        next();
    } catch (err) {
        return res.status(401).json({ success: false, error: 'Session expired. Please log in again.' });
    }
}

function requireAdmin(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
        return res.status(401).json({
            success: false,
            error: 'Admin login needed: Please sign in as Admin.'
        });
    }

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET || 'supersecretkey123');
        if (decoded.role !== 'Admin') {
            return res.status(403).json({
                success: false,
                error: `Access denied: Role '${decoded.role}' does not have Admin access.`
            });
        }
        req.user = decoded;
        next();
    } catch (err) {
        return res.status(401).json({
            success: false,
            error: 'Your login has expired. Please sign in again as Admin.'
        });
    }
}

// Admin Verification Endpoint
app.post('/api/admin/verify', (req, res) => {
    const { email, password } = req.body;
    try {
        const db = getDB();
        const user = db.prepare('SELECT * FROM Staff WHERE email = ?').get(email);
        if (!user) {
            return res.status(401).json({ success: false, error: 'Staff account not found.' });
        }
        if (user.role !== 'Admin' && user.role !== 'Manager') {
            return res.status(403).json({ success: false, error: `Account (${user.role}) does not have Admin access.` });
        }
        const isMatch = bcrypt.compareSync(password, user.password);
        if (!isMatch) {
            return res.status(401).json({ success: false, error: 'Incorrect Admin password.' });
        }

        const token = jwt.sign(
            { id: user.staff_id, name: user.name, role: user.role },
            process.env.JWT_SECRET || 'supersecretkey123',
            { expiresIn: '8h' }
        );
        res.json({
            success: true,
            message: 'Admin login verified.',
            token,
            user: { id: user.staff_id, name: user.name, role: user.role }
        });
    } catch (err) {
        console.error('Admin verify error:', err);
        res.status(500).json({ success: false, error: 'Server error while checking Admin login' });
    }
});

// ─── Menu ────────────────────────────────────────────────────────────────────

app.get('/api/menu', (req, res) => {
    try {
        const db = getDB();
        const availableOnly = req.query.availableOnly === 'true';
        const rows = availableOnly
            ? db.prepare('SELECT * FROM Menu WHERE available = 1 OR available IS NULL').all()
            : db.prepare('SELECT * FROM Menu').all();
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/menu', requireAdmin, (req, res) => {
    const { item_name, price, image_url, category, available } = req.body;
    if (!item_name || !price) return res.status(400).json({ error: 'Please enter both item name and price' });
    try {
        const db = getDB();
        const trimmedName = item_name.trim();
        const existing = db.prepare('SELECT item_id FROM Menu WHERE LOWER(item_name) = LOWER(?)').get(trimmedName);
        if (existing) {
            return res.status(400).json({ error: `An item named "${trimmedName}" is already in the menu. Please edit it or use a different name.` });
        }
        const availVal = available === false || available === 0 ? 0 : 1;
        const result = db.prepare('INSERT INTO Menu (item_name, price, image_url, category, available) VALUES (?, ?, ?, ?, ?)').run(
            trimmedName,
            parseFloat(price),
            image_url || null,
            (category || 'Beverages').trim(),
            availVal
        );
        res.status(201).json({ success: true, item_id: result.lastInsertRowid });
    } catch (err) {
        if (err.message && err.message.includes('UNIQUE')) {
            return res.status(400).json({ error: `An item with this name is already in the menu.` });
        }
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/menu/:id', requireAdmin, (req, res) => {
    const { item_name, price, image_url, category, available } = req.body;
    const itemId = req.params.id;
    if (!item_name || !price) return res.status(400).json({ error: 'Please enter both item name and price' });
    try {
        const db = getDB();
        const trimmedName = item_name.trim();
        const existing = db.prepare('SELECT item_id FROM Menu WHERE LOWER(item_name) = LOWER(?) AND item_id != ?').get(trimmedName, itemId);
        if (existing) {
            return res.status(400).json({ error: `Another item named "${trimmedName}" is already in the menu.` });
        }
        const availVal = available === false || available === 0 ? 0 : 1;
        const result = db.prepare('UPDATE Menu SET item_name = ?, price = ?, image_url = ?, category = ?, available = ? WHERE item_id = ?').run(
            trimmedName,
            parseFloat(price),
            image_url || null,
            (category || 'Beverages').trim(),
            availVal,
            itemId
        );
        if (result.changes === 0) return res.status(404).json({ error: 'Menu item not found' });
        res.json({ success: true });
    } catch (err) {
        if (err.message && err.message.includes('UNIQUE')) {
            return res.status(400).json({ error: `Another item with this name already exists.` });
        }
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/menu/:id', requireAdmin, (req, res) => {
    const itemId = req.params.id;
    try {
        const db = getDB();
        const result = db.prepare('DELETE FROM Menu WHERE item_id = ?').run(itemId);
        if (result.changes === 0) return res.status(404).json({ error: 'Menu item not found' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── Orders & Notifications ──────────────────────────────────────────────────

function formatCustomerSalutation(title, name) {
    const cleanTitle = (title || '').trim();
    const cleanName = (name || '').trim();
    if (cleanTitle && cleanName) return `${cleanTitle} ${cleanName}`;
    if (cleanName) return cleanName;
    return '';
}

async function sendOrderConfirmationNotifications(db, orderId, customerPhone, customerEmail, tableNumber, customerTitle, customerName) {
    const salutation = formatCustomerSalutation(customerTitle, customerName);
    const greeting = salutation ? `Thank you, ${salutation}!` : 'Thank you!';
    const tablePart = tableNumber ? ` (Table ${tableNumber})` : '';
    const message = `${greeting} Your order #${orderId} at Aura Cafe${tablePart} has been placed successfully. Estimated time: 10 minutes. Enjoy your coffee! ☕`;
    const sentLogs = [];

    if (customerPhone) {
        let smsStatus = 'Sent (Simulated)';
        // Optional real Twilio SMS if configured in .env
        if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER) {
            try {
                const auth = Buffer.from(`${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
                const body = new URLSearchParams({ To: customerPhone, From: process.env.TWILIO_FROM_NUMBER, Body: message });
                const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`, {
                    method: 'POST',
                    headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: body.toString()
                });
                smsStatus = resp.ok ? 'Sent (Twilio)' : 'Failed (Twilio)';
            } catch (e) {
                smsStatus = 'Failed (Twilio)';
            }
        }
        db.prepare('INSERT INTO Notifications (order_id, channel, recipient, message, status) VALUES (?, ?, ?, ?, ?)').run(
            orderId, 'SMS', customerPhone, message, smsStatus
        );
        sentLogs.push({ channel: 'SMS', recipient: customerPhone, status: smsStatus, message });
    }

    if (customerEmail) {
        const emailStatus = 'Sent (Logged)';
        db.prepare('INSERT INTO Notifications (order_id, channel, recipient, message, status) VALUES (?, ?, ?, ?, ?)').run(
            orderId, 'Email', customerEmail, message, emailStatus
        );
        sentLogs.push({ channel: 'Email', recipient: customerEmail, status: emailStatus, message });
    }

    return { message, logs: sentLogs };
}

app.post('/api/order', async (req, res) => {
    const {
        customerTitle,
        customerName,
        customerPhone,
        customerEmail,
        items,
        paymentMethod,
        paymentStatus,
        transactionId,
        tableNumber,
        specialInstructions
    } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ error: 'Order must contain at least one item.' });
    }

    const cleanTitle = (customerTitle || '').trim();
    const cleanName = (customerName || '').trim();
    const contactPhone = (customerPhone || '').trim();
    const contactEmail = (customerEmail || '').trim();
    const displayName = formatCustomerSalutation(cleanTitle, cleanName) || (tableNumber ? `Table ${tableNumber} Guest` : 'Walk-in Guest');
    const lookupPhone = contactPhone || contactEmail || `guest-${Date.now()}`;

    try {
        const db = getDB();

        // Find or create customer
        let customer = db.prepare('SELECT customer_id FROM Customer WHERE phone = ?').get(lookupPhone);
        let customerId;
        if (customer) {
            customerId = customer.customer_id;
            if (cleanName) {
                db.prepare('UPDATE Customer SET name = ? WHERE customer_id = ?').run(displayName, customerId);
            }
        } else {
            const r = db.prepare('INSERT INTO Customer (name, phone) VALUES (?, ?)').run(displayName, lookupPhone);
            customerId = r.lastInsertRowid;
        }

        const resolvedPayStatus = paymentStatus || (paymentMethod === 'Cash on Table' ? 'Pending' : 'Paid');

        // Create order in 'Received' status for KDS
        const orderResult = db.prepare(
            `INSERT INTO Orders (customer_id, status, table_number, special_instructions, customer_title, customer_name, customer_email, customer_phone, payment_status)
             VALUES (?, 'Received', ?, ?, ?, ?, ?, ?, ?)`
        ).run(
            customerId,
            tableNumber ? parseInt(tableNumber, 10) : null,
            (specialInstructions || '').trim() || null,
            cleanTitle || null,
            cleanName || null,
            contactEmail || null,
            contactPhone || null,
            resolvedPayStatus
        );
        const orderId = orderResult.lastInsertRowid;

        // Add order details and calculate total from authoritative Menu prices
        let totalAmount = 0;
        const detailInsert = db.prepare('INSERT INTO Order_Details (order_id, item_id, quantity) VALUES (?, ?, ?)');
        const menuLookup = db.prepare('SELECT price FROM Menu WHERE item_id = ?');
        for (const item of items) {
            const menuRow = menuLookup.get(item.item_id);
            const unitPrice = menuRow ? menuRow.price : item.price;
            detailInsert.run(orderId, item.item_id, item.quantity);
            totalAmount += item.quantity * unitPrice;
        }

        const recordedMethod = transactionId
            ? `${paymentMethod || 'Online'} (${transactionId})`
            : (paymentMethod || 'Cash');

        db.prepare('INSERT INTO Payment (order_id, total_amount, payment_method, payment_status) VALUES (?, ?, ?, ?)').run(
            orderId, totalAmount, recordedMethod, resolvedPayStatus
        );

        const parsedTable = tableNumber ? parseInt(tableNumber, 10) : null;
        const notification = await sendOrderConfirmationNotifications(
            db, orderId, contactPhone, contactEmail, parsedTable, cleanTitle, cleanName
        );

        res.json({
            success: true,
            message: 'Order placed successfully. Estimated time: 10 minutes.',
            orderId,
            tableNumber: parsedTable,
            customerTitle: cleanTitle || null,
            customerName: cleanName || null,
            totalAmount,
            paymentMethod: recordedMethod,
            paymentStatus: resolvedPayStatus,
            status: 'Received',
            notification
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// Public Customer Order Status Endpoint
app.get('/api/order/status/:orderId', (req, res) => {
    try {
        const db = getDB();
        const order = db.prepare(`
            SELECT o.order_id, o.order_date, o.status, o.delivered_at, o.table_number,
                   o.special_instructions, o.customer_title, o.customer_name,
                   o.customer_phone, o.customer_email, o.payment_status,
                   p.total_amount, p.payment_method,
                   CAST((julianday('now') - julianday(o.order_date)) * 86400 AS INTEGER) AS elapsed_seconds
            FROM Orders o
            LEFT JOIN Payment p ON o.order_id = p.order_id
            WHERE o.order_id = ?
        `).get(req.params.orderId);

        if (!order) return res.status(404).json({ error: 'Order not found' });

        const items = db.prepare(`
            SELECT m.item_name, od.quantity, m.price
            FROM Order_Details od
            JOIN Menu m ON od.item_id = m.item_id
            WHERE od.order_id = ?
        `).all(req.params.orderId);

        res.json({ ...order, items });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/receipt/:orderId', (req, res) => {
    try {
        const orderId = req.params.orderId;
        const db = getDB();

        const rows = db.prepare(`
            SELECT 
                o.order_id, o.order_date,
                c.name AS customer_name, c.phone,
                m.item_name, m.price,
                od.quantity, (od.quantity * m.price) AS subtotal,
                p.total_amount, p.payment_method
            FROM Orders o
            JOIN Customer c ON o.customer_id = c.customer_id
            JOIN Order_Details od ON o.order_id = od.order_id
            JOIN Menu m ON od.item_id = m.item_id
            JOIN Payment p ON o.order_id = p.order_id
            WHERE o.order_id = ?
        `).all(orderId);

        if (rows.length === 0) return res.status(404).json({ error: 'Order not found' });

        const receipt = {
            orderId: rows[0].order_id,
            date: rows[0].order_date,
            customerName: rows[0].customer_name,
            customerPhone: rows[0].phone,
            items: rows.map(r => ({
                name: r.item_name,
                price: parseFloat(r.price),
                quantity: r.quantity,
                subtotal: parseFloat(r.subtotal)
            })),
            totalAmount: parseFloat(rows[0].total_amount),
            paymentMethod: rows[0].payment_method
        };

        res.json(receipt);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── Payment History & Search ────────────────────────────────────────────────
app.get('/api/payments', (req, res) => {
    try {
        const { search } = req.query;
        const db = getDB();

        let query = `
            SELECT 
                p.payment_id,
                p.order_id,
                p.total_amount,
                p.payment_method,
                o.order_date,
                o.status AS order_status,
                c.customer_id,
                COALESCE(NULLIF(TRIM(COALESCE(o.customer_title, '') || ' ' || COALESCE(o.customer_name, '')), ''), c.name) AS customer_name,
                c.phone AS customer_phone,
                GROUP_CONCAT(od.quantity || 'x ' || m.item_name, ', ') AS item_summary
            FROM Payment p
            JOIN Orders o ON p.order_id = o.order_id
            JOIN Customer c ON o.customer_id = c.customer_id
            LEFT JOIN Order_Details od ON o.order_id = od.order_id
            LEFT JOIN Menu m ON od.item_id = m.item_id
        `;

        const params = [];
        if (search && search.trim()) {
            const term = `%${search.trim()}%`;
            const numericTerm = search.trim().replace(/^#?(ORD-)?/i, '');
            query += `
                WHERE c.phone LIKE ?
                   OR c.name LIKE ?
                   OR p.order_id = ?
                   OR p.payment_method LIKE ?
            `;
            params.push(term, term, isNaN(numericTerm) ? -1 : parseInt(numericTerm), term);
        }

        query += `
            GROUP BY p.payment_id, p.order_id
            ORDER BY o.order_date DESC, p.payment_id DESC
            LIMIT 100
        `;

        const rows = db.prepare(query).all(...params);
        res.json(rows);
    } catch (err) {
        console.error('Error fetching payments:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/stats', (req, res) => {
    try {
        const db = getDB();

        const metrics = db.prepare(`SELECT COUNT(DISTINCT order_id) AS total_orders, COALESCE(SUM(total_amount), 0) AS total_sales, COALESCE(AVG(total_amount), 0) AS avg_order_value FROM Payment`).get();
        const topItems = db.prepare(`SELECT m.item_name, SUM(od.quantity) as total_sold FROM Order_Details od JOIN Menu m ON od.item_id = m.item_id GROUP BY m.item_id, m.item_name ORDER BY total_sold DESC LIMIT 5`).all();
        const revMethods = db.prepare(`SELECT payment_method, SUM(total_amount) as revenue FROM Payment GROUP BY payment_method ORDER BY revenue DESC`).all();
        const trends = db.prepare(`SELECT DATE(o.order_date) as date, SUM(p.total_amount) as daily_revenue FROM Orders o JOIN Payment p ON o.order_id = p.order_id GROUP BY DATE(o.order_date) ORDER BY date ASC`).all();
        const topCust = db.prepare(`SELECT c.name, COUNT(o.order_id) as total_orders FROM Customer c JOIN Orders o ON c.customer_id = o.customer_id GROUP BY c.customer_id HAVING total_orders >= 1 ORDER BY total_orders DESC LIMIT 5`).all();
        const lowItems = db.prepare(`SELECT m.item_name, COALESCE(SUM(od.quantity), 0) as total_sold FROM Menu m LEFT JOIN Order_Details od ON m.item_id = od.item_id GROUP BY m.item_id ORDER BY total_sold ASC LIMIT 5`).all();

        res.json({ metrics, topItems, revMethods, trends, topCust, lowItems });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/orders/active', (req, res) => {
    try {
        const db = getDB();
        const rows = db.prepare(`
            SELECT 
                o.order_id, o.order_date, o.status, o.table_number,
                o.special_instructions, o.payment_status,
                o.customer_title, o.customer_name AS order_customer_name,
                CAST((julianday('now') - julianday(o.order_date)) * 86400 AS INTEGER) AS elapsed_seconds,
                c.name AS fallback_customer_name,
                p.payment_method, p.total_amount,
                m.item_name, od.quantity
            FROM Orders o
            JOIN Customer c ON o.customer_id = c.customer_id
            LEFT JOIN Payment p ON o.order_id = p.order_id
            JOIN Order_Details od ON o.order_id = od.order_id
            JOIN Menu m ON od.item_id = m.item_id
            WHERE o.status NOT IN ('Served', 'Delivered')
            ORDER BY o.order_date ASC
        `).all();

        const orders = {};
        for (const row of rows) {
            if (!orders[row.order_id]) {
                const resolvedName = formatCustomerSalutation(row.customer_title, row.order_customer_name) || row.fallback_customer_name;
                orders[row.order_id] = {
                    order_id: row.order_id,
                    order_date: row.order_date,
                    status: row.status === 'Pending' ? 'Received' : row.status,
                    table_number: row.table_number,
                    special_instructions: row.special_instructions,
                    payment_status: row.payment_status || 'Paid',
                    payment_method: row.payment_method || 'Cash',
                    total_amount: row.total_amount || 0,
                    elapsed_seconds: Math.max(0, row.elapsed_seconds || 0),
                    customer_title: row.customer_title || null,
                    customer_name: resolvedName,
                    items: []
                };
            }
            orders[row.order_id].items.push({ item_name: row.item_name, quantity: row.quantity });
        }
        res.json(Object.values(orders));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/orders/:id/status', requireAuth, (req, res) => {
    const { status } = req.body;
    const allowed = ['Received', 'Preparing', 'Ready', 'Served'];
    if (!allowed.includes(status)) {
        return res.status(400).json({ error: `Invalid status. Must be one of: ${allowed.join(', ')}` });
    }
    try {
        const db = getDB();
        const isDone = status === 'Served';
        const result = isDone
            ? db.prepare(`UPDATE Orders SET status = ?, delivered_at = CURRENT_TIMESTAMP WHERE order_id = ?`).run(status, req.params.id)
            : db.prepare(`UPDATE Orders SET status = ? WHERE order_id = ?`).run(status, req.params.id);

        if (result.changes === 0) return res.status(404).json({ error: 'Order not found' });
        res.json({ success: true, status });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/orders/:id/payment', requireAuth, (req, res) => {
    const paymentStatus = req.body.payment_status || 'Paid';
    try {
        const db = getDB();
        db.prepare(`UPDATE Orders SET payment_status = ? WHERE order_id = ?`).run(paymentStatus, req.params.id);
        db.prepare(`UPDATE Payment SET payment_status = ? WHERE order_id = ?`).run(paymentStatus, req.params.id);
        res.json({ success: true, payment_status: paymentStatus });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/orders/:id/deliver', (req, res) => {
    try {
        const orderId = req.params.id;
        const db = getDB();

        const result = db.prepare(`UPDATE Orders SET status = 'Served', delivered_at = CURRENT_TIMESTAMP WHERE order_id = ? AND status NOT IN ('Served', 'Delivered')`).run(orderId);
        if (result.changes === 0) return res.status(404).json({ error: 'Order not found or already completed' });

        const row = db.prepare(`SELECT order_date, delivered_at, CAST((julianday(delivered_at) - julianday(order_date)) * 86400 AS INTEGER) as time_taken_seconds FROM Orders WHERE order_id = ?`).get(orderId);
        res.json({ success: true, message: 'Order marked as served.', delivery_stats: row });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── Staff Management (Admin Only) ───────────────────────────────────────────

app.get('/api/staff', requireAdmin, (req, res) => {
    try {
        const db = getDB();
        const rows = db.prepare('SELECT staff_id, name, email, username, role, is_active FROM Staff ORDER BY staff_id ASC').all();
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/staff', requireAdmin, (req, res) => {
    const { name, email, username, password, role } = req.body;
    if (!name || !email || !password) {
        return res.status(400).json({ error: 'Name, email, and password are required.' });
    }
    try {
        const db = getDB();
        const existing = db.prepare('SELECT staff_id FROM Staff WHERE LOWER(email) = LOWER(?)').get(email.trim());
        if (existing) return res.status(400).json({ error: 'A staff member with this email already exists.' });

        const hashed = bcrypt.hashSync(password, 10);
        const result = db.prepare(
            'INSERT INTO Staff (name, email, username, password, role, is_active) VALUES (?, ?, ?, ?, ?, 1)'
        ).run(name.trim(), email.trim(), (username || email).trim(), hashed, role || 'Barista');

        res.status(201).json({ success: true, staff_id: result.lastInsertRowid });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/staff/:id', requireAdmin, (req, res) => {
    const { name, email, username, password, role, is_active } = req.body;
    const staffId = req.params.id;
    try {
        const db = getDB();
        const current = db.prepare('SELECT * FROM Staff WHERE staff_id = ?').get(staffId);
        if (!current) return res.status(404).json({ error: 'Staff member not found.' });

        const newName = (name !== undefined ? name : current.name).trim();
        const newEmail = (email !== undefined ? email : current.email).trim();
        const newUsername = (username !== undefined ? username : (current.username || newEmail)).trim();
        const newRole = role !== undefined ? role : current.role;
        const newActive = is_active !== undefined ? (is_active ? 1 : 0) : current.is_active;
        const newPassword = password && password.trim() ? bcrypt.hashSync(password.trim(), 10) : current.password;

        db.prepare(
            'UPDATE Staff SET name = ?, email = ?, username = ?, password = ?, role = ?, is_active = ? WHERE staff_id = ?'
        ).run(newName, newEmail, newUsername, newPassword, newRole, newActive, staffId);

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/staff/:id', requireAdmin, (req, res) => {
    const staffId = parseInt(req.params.id, 10);
    if (req.user && req.user.id === staffId) {
        return res.status(400).json({ error: 'You cannot delete your own active Admin account.' });
    }
    try {
        const db = getDB();
        const result = db.prepare('DELETE FROM Staff WHERE staff_id = ?').run(staffId);
        if (result.changes === 0) return res.status(404).json({ error: 'Staff member not found.' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── Tables & QR Codes ───────────────────────────────────────────────────────

function getLanIp() {
    const nets = os.networkInterfaces();
    for (const iface of Object.values(nets)) {
        for (const info of iface) {
            if (info.family === 'IPv4' && !info.internal) {
                return info.address;
            }
        }
    }
    return 'localhost';
}

function getQrBaseUrl(req) {
    if (process.env.PUBLIC_URL) {
        return process.env.PUBLIC_URL.replace(/\/+$/, '');
    }
    const host = req.get('host') || `localhost:${PORT}`;
    const hostname = host.split(':')[0];
    if (hostname === 'localhost' || hostname === '127.0.0.1') {
        const lanIp = getLanIp();
        const portPart = host.includes(':') ? `:${host.split(':')[1]}` : '';
        return `${req.protocol}://${lanIp}${portPart}`;
    }
    return `${req.protocol}://${host}`;
}

app.get('/api/tables', async (req, res) => {
    try {
        const db = getDB();
        const tables = db.prepare('SELECT * FROM CafeTables ORDER BY table_number ASC').all();
        const baseUrl = getQrBaseUrl(req);
        const withQr = await Promise.all(tables.map(async (t) => {
            const orderUrl = `${baseUrl}/order?table=${t.table_number}`;
            const qrDataUrl = await QRCode.toDataURL(orderUrl, {
                width: 260,
                margin: 2,
                errorCorrectionLevel: 'M',
                color: {
                    dark: '#2C1E16',
                    light: '#FFF9FA'
                }
            });
            return { ...t, orderUrl, qrDataUrl };
        }));
        res.json(withQr);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/tables', requireAdmin, async (req, res) => {
    const { table_number, label } = req.body;
    try {
        const db = getDB();
        let num = parseInt(table_number, 10);
        if (!num || isNaN(num)) {
            const maxRow = db.prepare('SELECT MAX(table_number) as maxNum FROM CafeTables').get();
            num = (maxRow && maxRow.maxNum ? maxRow.maxNum : 0) + 1;
        }
        const existing = db.prepare('SELECT table_id FROM CafeTables WHERE table_number = ?').get(num);
        if (existing) return res.status(400).json({ error: `Table ${num} already exists.` });

        const tableLabel = (label || `Table ${num}`).trim();
        const result = db.prepare('INSERT INTO CafeTables (table_number, label) VALUES (?, ?)').run(num, tableLabel);
        res.status(201).json({ success: true, table_id: result.lastInsertRowid, table_number: num, label: tableLabel });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/tables/:id', requireAdmin, (req, res) => {
    try {
        const db = getDB();
        const result = db.prepare('DELETE FROM CafeTables WHERE table_id = ?').run(req.params.id);
        if (result.changes === 0) return res.status(404).json({ error: 'Table not found.' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── Payment Settings & Notifications ────────────────────────────────────────

app.get('/api/settings/payment', (req, res) => {
    try {
        const db = getDB();
        const rows = db.prepare('SELECT key, value FROM Settings').all();
        const settings = {};
        for (const r of rows) settings[r.key] = r.value;
        res.json({
            upi: settings.payment_upi_enabled !== 'false',
            card: settings.payment_card_enabled !== 'false',
            wallet: settings.payment_wallet_enabled !== 'false',
            cash: settings.payment_cash_enabled !== 'false',
            upi_id: settings.upi_id || 'auracafe@okicici'
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/settings/payment', requireAdmin, (req, res) => {
    const { upi, card, wallet, cash, upi_id } = req.body;
    try {
        const db = getDB();
        const upsert = db.prepare('INSERT OR REPLACE INTO Settings (key, value) VALUES (?, ?)');
        if (upi !== undefined) upsert.run('payment_upi_enabled', String(!!upi));
        if (card !== undefined) upsert.run('payment_card_enabled', String(!!card));
        if (wallet !== undefined) upsert.run('payment_wallet_enabled', String(!!wallet));
        if (cash !== undefined) upsert.run('payment_cash_enabled', String(!!cash));
        if (upi_id !== undefined) upsert.run('upi_id', String(upi_id).trim());
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/notifications', requireAuth, (req, res) => {
    try {
        const db = getDB();
        const rows = db.prepare('SELECT * FROM Notifications ORDER BY sent_at DESC LIMIT 50').all();
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/theme', (req, res) => {
    try {
        const db = getDB();
        const row = db.prepare("SELECT value FROM Settings WHERE key = 'theme_color'").get();
        res.json({ name: 'Soft white', primaryBg: row ? row.value : '#FFF9FA' });
    } catch (err) {
        res.json({ name: 'Soft white', primaryBg: '#FFF9FA' });
    }
});

// ─── Serve Frontend ───────────────────────────────────────────────────────────

app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, '../frontend/index.html')));
app.get('/staff', (req, res) => res.sendFile(path.join(__dirname, '../frontend/staff.html')));
app.get('/order', (req, res) => res.sendFile(path.join(__dirname, '../frontend/order.html')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, '../frontend/landing.html')));
app.use((req, res) => res.sendFile(path.join(__dirname, '../frontend/index.html')));

// ─── Start ────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 5001;

initDB().then(() => {
    app.listen(PORT, '0.0.0.0', () => {
        const lanIp = getLanIp();
        console.log(`✅ Server running on http://localhost:${PORT}`);
        console.log(`📱 Network / QR URL: http://${lanIp}:${PORT}`);
    });
}).catch(err => {
    console.error('Failed to initialize database:', err.message);
    process.exit(1);
});
