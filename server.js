require('dotenv').config();
const express = require('express');
const cors = require('cors');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const { google } = require('googleapis');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 5000;
const GOOGLE_SHEET_ID = process.env.GOOGLE_SHEET_ID || '1GzbNJFIqSDKpiLel2jF7iv_ugeMllswExNeWRFGuLDE';
const ENROLLMENTS_SHEET_GID = Number(process.env.ENROLLMENTS_SHEET_GID || 0);
let enrollmentSheetName = process.env.ENROLLMENTS_SHEET_NAME || 'Sheet1';
let enrollmentSheetRange = `${enrollmentSheetName}!A:L`;
let enrollmentSheetResolved = false;
let enrollmentSheetAccess = false;
const PAYMENT_TIMEZONE = process.env.PAYMENT_TIMEZONE || 'Asia/Kolkata';

function sheetRange(sheetName, cells) {
    const escapedName = sheetName.replace(/'/g, "''");
    return `'${escapedName}'!${cells}`;
}

enrollmentSheetRange = sheetRange(enrollmentSheetName, 'A:L');

async function resolveEnrollmentSheetRange() {
    if (enrollmentSheetResolved || !sheetsReady) return enrollmentSheetRange;

    try {
        const spreadsheet = await sheets.spreadsheets.get({
            spreadsheetId: GOOGLE_SHEET_ID,
            fields: 'sheets.properties'
        });
        enrollmentSheetAccess = true;
        const targetSheet = (spreadsheet.data.sheets || []).find(sheet =>
            Number(sheet.properties?.sheetId) === ENROLLMENTS_SHEET_GID
        );
        if (targetSheet?.properties?.title) {
            enrollmentSheetName = targetSheet.properties.title;
            enrollmentSheetRange = sheetRange(enrollmentSheetName, 'A:L');
        }
    } catch (error) {
        console.error('Failed to resolve enrollment sheet tab:', error.message);
    }

    enrollmentSheetResolved = true;
    return enrollmentSheetRange;
}

function getPaymentDateFields(date = new Date()) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-IN', {
        timeZone: PAYMENT_TIMEZONE,
        weekday: 'long',
        day: '2-digit',
        month: 'long',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
    }).formatToParts(date).map(part => [part.type, part.value]));

    return {
        paymentDateTime: `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}:${parts.second} ${parts.dayPeriod}`,
        paymentWeekday: parts.weekday,
        paymentDate: parts.day,
        paymentMonth: parts.month,
        paymentYear: parts.year
    };
}

// Middleware - Configure CORS for production
app.use(cors({
    origin: [
        'http://localhost:5000',
        'http://127.0.0.1:5000',
        'https://xenztechnologies.in',
        'http://xenztechnologies.in',
        'https://www.xenztechnologies.in',
        'http://www.xenztechnologies.in'
    ],
    credentials: true
}));
app.use(express.json());
app.use(express.static(path.join(__dirname)));

// Initialize Razorpay (only if credentials are configured)
let razorpay = null;
let razorpayReady = false;

if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
    razorpay = new Razorpay({
        key_id: process.env.RAZORPAY_KEY_ID,
        key_secret: process.env.RAZORPAY_KEY_SECRET
    });
    razorpayReady = true;
    console.log('Razorpay initialized successfully');
} else {
    console.log('WARNING: Razorpay credentials not configured. Payment features will not work.');
}

// Google Sheets Authentication
let sheets;
let sheetsReady = false;

async function initGoogleSheets() {
    try {
        if (!process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || !process.env.GOOGLE_PRIVATE_KEY) {
            console.log('Google Sheets credentials not configured. Data will be stored locally.');
            return;
        }

        const auth = new google.auth.GoogleAuth({
            credentials: {
                client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
                private_key: process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, '\n')
            },
            scopes: ['https://www.googleapis.com/auth/spreadsheets']
        });

        sheets = google.sheets({ version: 'v4', auth });
        sheetsReady = true;
        console.log('Google Sheets connected successfully');
    } catch (error) {
        console.error('Failed to initialize Google Sheets:', error.message);
    }
}

initGoogleSheets();

// WhatsApp Cloud API - Send enrollment confirmation
async function sendWhatsAppConfirmation(phone, name) {
    if (!process.env.WHATSAPP_PHONE_NUMBER_ID || !process.env.WHATSAPP_ACCESS_TOKEN) {
        console.log('WhatsApp not configured. Skipping message.');
        return;
    }

    const url = `https://graph.facebook.com/v21.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`;

    const response = await fetch(url, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            messaging_product: 'whatsapp',
            to: `91${phone}`,
            type: 'template',
            template: {
                name: process.env.WHATSAPP_TEMPLATE_NAME || 'enrollment_confirmation',
                language: { code: 'en' },
                components: [{
                    type: 'body',
                    parameters: [{ type: 'text', text: name }]
                }]
            }
        })
    });

    const result = await response.json();
    if (result.error) {
        throw new Error(result.error.message);
    }
    return result;
}

// Local storage fallback (when Google Sheets is not configured)
let localStudents = [];
let localRatings = [];

const INITIAL_RATING = 3.0;
const RATINGS_SHEET_RANGE = `${process.env.RATINGS_SHEET_NAME || 'Ratings'}!A:C`;

function getRatingSummary(ratings) {
    const validRatings = ratings
        .map(r => Number(r.rating))
        .filter(r => Number.isInteger(r) && r >= 1 && r <= 5);

    if (!validRatings.length) {
        return { average: INITIAL_RATING, count: 0 };
    }

    const average = validRatings.reduce((sum, rating) => sum + rating, 0) / validRatings.length;
    return { average: Number(average.toFixed(1)), count: validRatings.length };
}

async function getRatingsFromSheets() {
    if (!sheetsReady) {
        return localRatings;
    }

    try {
        const response = await sheets.spreadsheets.values.get({
            spreadsheetId: GOOGLE_SHEET_ID,
            range: RATINGS_SHEET_RANGE
        });

        const rows = response.data.values || [];
        return rows.slice(1).map(row => ({
            email: row[0] || '',
            rating: row[1] || '',
            ratedAt: row[2] || ''
        }));
    } catch (error) {
        console.error('Failed to fetch ratings from Sheets:', error.message);
        return localRatings;
    }
}

async function saveRating(ratingData) {
    if (!sheetsReady) {
        localRatings.push(ratingData);
        return true;
    }

    try {
        await sheets.spreadsheets.values.append({
            spreadsheetId: GOOGLE_SHEET_ID,
            range: RATINGS_SHEET_RANGE,
            valueInputOption: 'USER_ENTERED',
            requestBody: {
                values: [[ratingData.email, ratingData.rating, ratingData.ratedAt]]
            }
        });
        return true;
    } catch (error) {
        console.error('Failed to save rating to Sheets:', error.message);
        localRatings.push(ratingData);
        return false;
    }
}

// Helper: Save to Google Sheets
async function saveToSheets(studentData) {
    if (!sheetsReady) {
        localStudents.push(studentData);
        console.log('Saved locally:', studentData);
        return true;
    }

    try {
        const enrollmentRange = await resolveEnrollmentSheetRange();
        // Keep the new date columns self-describing even on an existing sheet.
        await sheets.spreadsheets.values.update({
            spreadsheetId: GOOGLE_SHEET_ID,
            range: sheetRange(enrollmentSheetName, 'H1:L1'),
            valueInputOption: 'RAW',
            requestBody: {
                values: [['Payment Date & Time', 'Weekday', 'Date', 'Month', 'Year']]
            }
        });
        await sheets.spreadsheets.values.append({
            spreadsheetId: GOOGLE_SHEET_ID,
            range: enrollmentRange,
            valueInputOption: 'USER_ENTERED',
            requestBody: {
                values: [[
                    studentData.name,
                    studentData.mobile,
                    studentData.email,
                    studentData.amount,
                    studentData.paymentId,
                    studentData.orderId,
                    studentData.enrolledAt,
                    studentData.paymentDateTime,
                    studentData.paymentWeekday,
                    studentData.paymentDate,
                    studentData.paymentMonth,
                    studentData.paymentYear
                ]]
            }
        });
        console.log('Saved to Google Sheets:', studentData);
        return true;
    } catch (error) {
        console.error('Failed to save to Sheets:', error.message);
        localStudents.push(studentData);
        return false;
    }
}

// Helper: Get all students from Google Sheets
async function getStudentsFromSheets() {
    if (!sheetsReady) {
        return localStudents;
    }

    try {
        const enrollmentRange = await resolveEnrollmentSheetRange();
        const response = await sheets.spreadsheets.values.get({
            spreadsheetId: GOOGLE_SHEET_ID,
            range: enrollmentRange
        });

        const rows = response.data.values || [];
        if (rows.length <= 1) return []; // Only header or empty

        return rows.slice(1).map(row => ({
            name: row[0] || '',
            mobile: row[1] || '',
            email: row[2] || '',
            amount: row[3] || '',
            paymentId: row[4] || '',
            orderId: row[5] || '',
            enrolledAt: row[6] || '',
            paymentDateTime: row[7] || '',
            paymentWeekday: row[8] || '',
            paymentDate: row[9] || '',
            paymentMonth: row[10] || '',
            paymentYear: row[11] || ''
        }));
    } catch (error) {
        console.error('Failed to fetch from Sheets:', error.message);
        return localStudents;
    }
}

// ==================== API ROUTES ====================

// Health check
app.get('/api/health', async (req, res) => {
    if (sheetsReady) await resolveEnrollmentSheetRange();
    res.json({
        status: 'ok',
        sheetsConnected: sheetsReady,
        enrollmentSheetAccessible: enrollmentSheetAccess,
        enrollmentSheetName,
        razorpayConfigured: razorpayReady,
        whatsappConfigured: !!(process.env.WHATSAPP_PHONE_NUMBER_ID && process.env.WHATSAPP_ACCESS_TOKEN)
    });
});

// Get Razorpay Key (for frontend)
app.get('/api/razorpay-key', (req, res) => {
    res.json({ key: process.env.RAZORPAY_KEY_ID });
});

// Public rating summary. Student emails are never returned.
app.get('/api/ratings', async (req, res) => {
    try {
        const ratings = await getRatingsFromSheets();
        res.json(getRatingSummary(ratings));
    } catch (error) {
        console.error('Failed to fetch ratings:', error.message);
        res.status(500).json({ error: 'Failed to fetch ratings' });
    }
});

// Submit one student rating.
app.post('/api/ratings', async (req, res) => {
    try {
        const email = String(req.body.email || '').trim().toLowerCase();
        const rating = Number(req.body.rating);

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ error: 'Please enter a valid email address' });
        }

        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
            return res.status(400).json({ error: 'Rating must be a whole number from 1 to 5' });
        }

        const ratings = await getRatingsFromSheets();
        if (ratings.some(item => String(item.email).toLowerCase() === email)) {
            return res.status(409).json({ error: 'This email has already submitted a rating' });
        }

        await saveRating({ email, rating, ratedAt: new Date().toISOString() });
        const updatedRatings = await getRatingsFromSheets();
        res.status(201).json(getRatingSummary(updatedRatings));
    } catch (error) {
        console.error('Failed to save rating:', error.message);
        res.status(500).json({ error: 'Failed to save rating' });
    }
});

// REMOVED: Unprotected meet-link endpoint was a security risk
// The meet link is now only returned through /api/verify-payment after successful payment verification

// Create Razorpay Order
app.post('/api/create-order', async (req, res) => {
    try {
        if (!razorpayReady) {
            return res.status(503).json({ error: 'Payment service not configured' });
        }

        const { name, mobile, email } = req.body;

        if (!name || !mobile || !email) {
            return res.status(400).json({ error: 'Missing required fields' });
        }

        const options = {
            amount: parseInt(process.env.ENROLLMENT_PRICE) || 3700, // Amount in paise
            currency: 'INR',
            receipt: `xenz_${Date.now()}`,
            notes: {
                name,
                mobile,
                email
            }
        };

        const order = await razorpay.orders.create(options);
        res.json({
            orderId: order.id,
            amount: order.amount,
            currency: order.currency
        });
    } catch (error) {
        console.error('Order creation failed:', error);
        res.status(500).json({ error: 'Failed to create order' });
    }
});

// Verify Payment and Save Student
app.post('/api/verify-payment', async (req, res) => {
    try {
        const {
            razorpay_order_id,
            razorpay_payment_id,
            razorpay_signature,
            name,
            mobile,
            email
        } = req.body;

        // Verify signature
        const body = razorpay_order_id + '|' + razorpay_payment_id;
        const expectedSignature = crypto
            .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
            .update(body.toString())
            .digest('hex');

        if (expectedSignature !== razorpay_signature) {
            return res.status(400).json({ error: 'Invalid payment signature' });
        }

        // Save student data
        const paymentDateFields = getPaymentDateFields();
        const studentData = {
            name,
            mobile,
            email,
            amount: (parseInt(process.env.ENROLLMENT_PRICE) || 3700) / 100,
            paymentId: razorpay_payment_id,
            orderId: razorpay_order_id,
            enrolledAt: new Date().toISOString(),
            ...paymentDateFields
        };

        await saveToSheets(studentData);

        // Send WhatsApp enrollment confirmation
        try {
            await sendWhatsAppConfirmation(mobile, name);
            console.log('WhatsApp confirmation sent to:', mobile);
        } catch (whatsappError) {
            console.error('WhatsApp send failed:', whatsappError.message);
        }

        res.json({
            success: true,
            message: 'Payment verified and enrollment successful',
            meetLink: process.env.MEET_LINK
        });
    } catch (error) {
        console.error('Payment verification failed:', error);
        res.status(500).json({ error: 'Payment verification failed' });
    }
});

// ==================== ADMIN ROUTES ====================

// Simple middleware for admin auth
const adminAuth = (req, res, next) => {
    const password = req.headers['x-admin-password'] || req.query.password;
    if (password !== process.env.ADMIN_PASSWORD) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
};

// Admin login verification
app.post('/api/admin/login', (req, res) => {
    const { password } = req.body;
    if (password === process.env.ADMIN_PASSWORD) {
        res.json({ success: true });
    } else {
        res.status(401).json({ error: 'Invalid password' });
    }
});

// Get all students (admin only)
app.get('/api/students', adminAuth, async (req, res) => {
    try {
        const students = await getStudentsFromSheets();
        res.json(students);
    } catch (error) {
        console.error('Failed to fetch students:', error);
        res.status(500).json({ error: 'Failed to fetch students' });
    }
});

// Get analytics (admin only)
app.get('/api/analytics', adminAuth, async (req, res) => {
    try {
        const students = await getStudentsFromSheets();

        const totalEnrollments = students.length;
        const totalRevenue = students.reduce((sum, s) => sum + (parseFloat(s.amount) || 0), 0);

        // Group by date
        const enrollmentsByDate = {};
        students.forEach(s => {
            const date = s.enrolledAt ? s.enrolledAt.split('T')[0] : 'Unknown';
            enrollmentsByDate[date] = (enrollmentsByDate[date] || 0) + 1;
        });

        // Last 7 days data
        const last7Days = [];
        for (let i = 6; i >= 0; i--) {
            const date = new Date();
            date.setDate(date.getDate() - i);
            const dateStr = date.toISOString().split('T')[0];
            last7Days.push({
                date: dateStr,
                count: enrollmentsByDate[dateStr] || 0
            });
        }

        res.json({
            totalEnrollments,
            totalRevenue,
            enrollmentsByDate: last7Days,
            recentEnrollments: students.slice(-10).reverse()
        });
    } catch (error) {
        console.error('Failed to fetch analytics:', error);
        res.status(500).json({ error: 'Failed to fetch analytics' });
    }
});

// Export to CSV (admin only)
app.get('/api/export', adminAuth, async (req, res) => {
    try {
        const students = await getStudentsFromSheets();

        const csvHeader = 'Name,Mobile,Email,Amount,Payment ID,Order ID,Enrolled At,Payment Date & Time,Weekday,Date,Month,Year\n';
        const csvRows = students.map(s =>
            `"${s.name}","${s.mobile}","${s.email}","${s.amount}","${s.paymentId}","${s.orderId}","${s.enrolledAt}","${s.paymentDateTime}","${s.paymentWeekday}","${s.paymentDate}","${s.paymentMonth}","${s.paymentYear}"`
        ).join('\n');

        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename=xenz-students.csv');
        res.send(csvHeader + csvRows);
    } catch (error) {
        console.error('Failed to export:', error);
        res.status(500).json({ error: 'Failed to export' });
    }
});

// Serve frontend
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Start server
app.listen(PORT, () => {
    console.log(`
╔═══════════════════════════════════════════════════╗
║         XenZ Technologies Backend Server          ║
╠═══════════════════════════════════════════════════╣
║  Server running at: http://localhost:${PORT}         ║
║  Google Sheets: ${sheetsReady ? 'Connected' : 'Not configured (using local storage)'}
║  Razorpay: ${process.env.RAZORPAY_KEY_ID ? 'Configured' : 'Not configured'}
║  WhatsApp: ${process.env.WHATSAPP_PHONE_NUMBER_ID ? 'Configured' : 'Not configured'}
╚═══════════════════════════════════════════════════╝
    `);
});
