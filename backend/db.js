const Database = require('better-sqlite3');
const path = require('path');
const bcrypt = require('bcryptjs');

const DB_PATH = path.join(__dirname, 'cafe_management.sqlite');
let db;

function initDB() {
    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');

    // Create tables
    db.exec(`
        CREATE TABLE IF NOT EXISTS Staff (
            staff_id   INTEGER PRIMARY KEY AUTOINCREMENT,
            name       TEXT NOT NULL,
            email      TEXT UNIQUE NOT NULL,
            password   TEXT NOT NULL,
            role       TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS Customer (
            customer_id INTEGER PRIMARY KEY AUTOINCREMENT,
            name        TEXT NOT NULL,
            phone       TEXT UNIQUE NOT NULL
        );

        CREATE TABLE IF NOT EXISTS Menu (
            item_id   INTEGER PRIMARY KEY AUTOINCREMENT,
            item_name TEXT UNIQUE NOT NULL,
            price     REAL NOT NULL
        );

        CREATE TABLE IF NOT EXISTS Orders (
            order_id    INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_id INTEGER NOT NULL,
            order_date  DATETIME DEFAULT CURRENT_TIMESTAMP,
            status      TEXT DEFAULT 'Pending',
            delivered_at DATETIME,
            FOREIGN KEY (customer_id) REFERENCES Customer(customer_id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS Order_Details (
            order_detail_id INTEGER PRIMARY KEY AUTOINCREMENT,
            order_id        INTEGER NOT NULL,
            item_id         INTEGER NOT NULL,
            quantity        INTEGER NOT NULL CHECK (quantity > 0),
            FOREIGN KEY (order_id) REFERENCES Orders(order_id) ON DELETE CASCADE,
            FOREIGN KEY (item_id)  REFERENCES Menu(item_id)   ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS Payment (
            payment_id     INTEGER PRIMARY KEY AUTOINCREMENT,
            order_id       INTEGER UNIQUE NOT NULL,
            total_amount   REAL NOT NULL,
            payment_method TEXT NOT NULL,
            payment_status TEXT DEFAULT 'Paid',
            FOREIGN KEY (order_id) REFERENCES Orders(order_id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS CafeTables (
            table_id     INTEGER PRIMARY KEY AUTOINCREMENT,
            table_number INTEGER UNIQUE NOT NULL,
            label        TEXT NOT NULL,
            is_active    INTEGER DEFAULT 1,
            created_at   DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS Settings (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS Notifications (
            notification_id INTEGER PRIMARY KEY AUTOINCREMENT,
            order_id        INTEGER NOT NULL,
            channel         TEXT NOT NULL,
            recipient       TEXT NOT NULL,
            message         TEXT NOT NULL,
            status          TEXT DEFAULT 'Sent',
            sent_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (order_id) REFERENCES Orders(order_id) ON DELETE CASCADE
        );
    `);

    const ensureColumn = (table, column, definition) => {
        const cols = db.prepare(`PRAGMA table_info(${table})`).all();
        if (!cols.some(c => c.name === column)) {
            db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
        }
    };

    // Migrations for existing databases
    ensureColumn('Staff', 'username', 'TEXT');
    ensureColumn('Staff', 'is_active', 'INTEGER DEFAULT 1');

    ensureColumn('Menu', 'image_url', 'TEXT');
    ensureColumn('Menu', 'category', "TEXT DEFAULT 'Beverages'");
    ensureColumn('Menu', 'available', 'INTEGER DEFAULT 1');

    ensureColumn('Orders', 'table_number', 'INTEGER');
    ensureColumn('Orders', 'special_instructions', 'TEXT');
    ensureColumn('Orders', 'customer_title', 'TEXT');
    ensureColumn('Orders', 'customer_name', 'TEXT');
    ensureColumn('Orders', 'customer_email', 'TEXT');
    ensureColumn('Orders', 'customer_phone', 'TEXT');
    ensureColumn('Orders', 'payment_status', "TEXT DEFAULT 'Paid'");

    ensureColumn('Payment', 'payment_status', "TEXT DEFAULT 'Paid'");

    // Seed Tables 1-5 if empty
    const tableCount = db.prepare('SELECT COUNT(*) as count FROM CafeTables').get();
    if (tableCount.count === 0) {
        const insertTable = db.prepare('INSERT INTO CafeTables (table_number, label) VALUES (?, ?)');
        for (let i = 1; i <= 5; i++) {
            insertTable.run(i, `Table ${i}`);
        }
    }

    // Seed default payment settings if empty
    const defaultSettings = {
        payment_upi_enabled: 'true',
        payment_card_enabled: 'true',
        payment_wallet_enabled: 'true',
        payment_cash_enabled: 'true',
        upi_id: 'auracafe@okicici',
        theme_color: '#FFF9FA'
    };
    const insertSetting = db.prepare('INSERT OR IGNORE INTO Settings (key, value) VALUES (?, ?)');
    for (const [k, v] of Object.entries(defaultSettings)) {
        insertSetting.run(k, v);
    }

    // Seed default staff if empty
    const staffCount = db.prepare('SELECT COUNT(*) as count FROM Staff').get();
    if (staffCount.count === 0) {
        const hashed = bcrypt.hashSync('password123', 10);
        db.prepare(`INSERT INTO Staff (name, email, password, role) VALUES (?, ?, ?, ?)`).run('Alice Manager', 'alice@aura.cafe', hashed, 'Manager');
        db.prepare(`INSERT INTO Staff (name, email, password, role) VALUES (?, ?, ?, ?)`).run('Bob Barista', 'bob@aura.cafe', hashed, 'Barista');
        db.prepare(`INSERT INTO Staff (name, email, password, role) VALUES (?, ?, ?, ?)`).run('Ram', 'ram@gmail.com', hashed, 'Manager');
        console.log('Seeded default staff with password: password123');
    }

    // Ensure dedicated Admin account always exists
    const adminUser = db.prepare("SELECT * FROM Staff WHERE email = 'admin@aura.cafe'").get();
    if (!adminUser) {
        const hashedAdmin = bcrypt.hashSync('admin123', 10);
        db.prepare(`INSERT INTO Staff (name, email, password, role) VALUES (?, ?, ?, ?)`).run('Admin Master', 'admin@aura.cafe', hashedAdmin, 'Admin');
        console.log('Created default Admin user: admin@aura.cafe / admin123');
    }

    // Seed Menu if empty
    const menuCount = db.prepare('SELECT COUNT(*) as count FROM Menu').get();
    if (menuCount.count === 0) {
        const items = [
            ['Espresso', 60], ['Latte', 90], ['Cappuccino', 80],
            ['Blueberry Muffin', 100], ['Croissant', 40], ['Iced Frap', 120],
            ['Green Tea', 50], ['Milk Tea', 70], ['Ice Cream', 80]
        ];
        const insert = db.prepare('INSERT INTO Menu (item_name, price) VALUES (?, ?)');
        for (const [name, price] of items) insert.run(name, price);
    }

    console.log('Database initialized successfully with SQLite!');
    return Promise.resolve(); // Keep async-compatible API
}

function getDB() {
    if (!db) throw new Error('DB not initialized. Call initDB first.');
    return db;
}

module.exports = { initDB, getDB };
