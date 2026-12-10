
import pandas as pd
from pathlib import Path

# =====================================
# 1. LOAD DATASET
# =====================================

folder = Path(__file__).parent

file_path = folder / "HR-Employee data.csv.xlsx"

df = pd.read_excel(file_path, engine="openpyxl")

print("Original Dataset Shape:", df.shape)


# =====================================
# 2. CHECK DUPLICATES
# =====================================

print("\n========== DUPLICATE CHECK ==========")

duplicate_count = df.duplicated().sum()

print("Duplicate Records:", duplicate_count)

# Remove only completely identical rows
df = df.drop_duplicates()


# =====================================
# 3. CHECK MISSING VALUES
# =====================================

print("\n========== MISSING VALUE CHECK ==========")

print(df.isnull().sum())

if df.isnull().sum().sum() > 0:
    print("Warning: Missing values detected.")
else:
    print("No missing values found.")


# =====================================
# 4. CHECK TARGET COLUMN
# =====================================

print("\n========== ATTRITION CHECK ==========")

print(df["Attrition"].value_counts())

valid_targets = {"Yes", "No"}

if not set(df["Attrition"].unique()).issubset(valid_targets):
    raise ValueError("Unexpected values found in Attrition column.")


# =====================================
# 5. CHECK REQUIRED COLUMNS
# =====================================

required_columns = [
    "Age",
    "Attrition",
    "BusinessTravel",
    "Department",
    "DistanceFromHome",
    "EnvironmentSatisfaction",
    "JobInvolvement",
    "JobLevel",
    "JobSatisfaction",
    "MonthlyIncome",
    "NumCompaniesWorked",
    "OverTime",
    "PerformanceRating",
    "TotalWorkingYears",
    "WorkLifeBalance",
    "YearsAtCompany"
]

missing_columns = [
    col for col in required_columns if col not in df.columns
]

if missing_columns:
    raise ValueError(f"Missing columns: {missing_columns}")

df = df[required_columns].copy()


# =====================================
# 6. SAVE CLEANED DATASET
# =====================================

output_path = folder / "cleaned_employee_data.csv"

df.to_csv(output_path, index=False)

print("\n========== CLEANING SUMMARY ==========")

print("Final Rows:", len(df))
print("Final Columns:", len(df.columns))
print("Saved File:", output_path)

print("\nDataset cleaning completed successfully!")
