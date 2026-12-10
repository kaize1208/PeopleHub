# PeopleHub: Web-Based Employee Self-Service (ESS) Portal for SMEs

Final Year Project, BIT (Hons) in Software Systems Development, TAR UMT Johor Branch.
Student: Tay Kai Ze & Teng Yu Hang. Supervisor: Cik Nadhrah Binti Abdul Hadi.

A web-based HR system with an Employee Self-Service portal, workforce analytics and
AI-based employee turnover prediction (Decision Tree).

## Roles
HR Administrator, Employee, Executive, Director.

## Structure
| Folder | Content |
|---|---|
| `ess-portal/` | Frontend pages (HTML, CSS, JavaScript) |
| `ess-portal/backend/` | Node.js + Express.js REST API (port 3001) and automated tests |
| `ess-portal/dataset/` | Flask AI service (port 5000), model training script, trained model |
| `database/peoplehub_db.sql` | MySQL database with sample (demo) data |

## Requirements
XAMPP (Apache, MySQL, phpMyAdmin), Node.js with npm, Python 3 with Flask, Scikit-learn, Pandas, NumPy, Joblib.

## Setup
1. Start Apache and MySQL in XAMPP. Import `database/peoplehub_db.sql` in phpMyAdmin.
2. Copy the `ess-portal` folder into `htdocs` (for example `htdocs/FYP_System/ess-portal`).
3. Backend: `cd ess-portal/backend`, then `npm install`, then `node server.js`.
4. AI service: `cd ess-portal/dataset`, then `python app.py`.
5. Open `http://localhost/FYP_System/ess-portal/` in the browser.

Demo accounts are listed in Appendix A of the report. The database connection uses the
default XAMPP settings (empty password) and must be changed for any real deployment.

## Tests
`cd ess-portal/backend` and run `npm test` (30 unit tests and 8 integration tests; the
integration tests start the Flask service automatically).

## Data note
All employee data is sample data for demonstration. The model is trained on the public
IBM HR attrition dataset.
