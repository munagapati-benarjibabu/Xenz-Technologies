## Student ratings

The homepage starts at 3.0★ and lets each student submit one 1–5 star rating
with an email address. The public page displays only the average and number of
ratings; email addresses are never returned by the public API.

When Google Sheets is enabled, create a separate tab named `Ratings` with
these headers in row 1:

`Email | Rating | Rated At`

Set `RATINGS_SHEET_NAME=Ratings` in the backend environment. If Google Sheets
is not configured, ratings use the existing in-memory fallback and will reset
when the server restarts.

After a successful Razorpay payment, enrollment details are appended to the
enrollment sheet configured by `GOOGLE_SHEET_ID` and `ENROLLMENTS_SHEET_NAME`.
The enrollment columns are: `Name | Mobile | Email | Amount | Payment ID |
Order ID | Enrolled At | Payment Date & Time | Weekday | Date | Month | Year`.
Payment date fields use `PAYMENT_TIMEZONE`, which defaults to `Asia/Kolkata`.
The backend resolves the first tab by `ENROLLMENTS_SHEET_GID=0`, so the tab does
not have to be named `Sheet1`.
