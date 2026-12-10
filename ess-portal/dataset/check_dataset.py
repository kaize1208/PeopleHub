
import pandas as pd
from pathlib import Path

# Get the Excel file from the same folder
file_path = Path(__file__).parent / "HR-Employee data.csv.xlsx"

# Read Excel dataset
df = pd.read_excel(file_path, engine="openpyxl")

print("\n========== DATASET INFORMATION ==========")

print("Total Rows:", df.shape[0])
print("Total Columns:", df.shape[1])

print("\n========== FIRST 5 RECORDS ==========")
print(df.head())

print("\n========== COLUMN NAMES ==========")
for column in df.columns:
    print(column)

print("\n========== MISSING VALUES ==========")
print(df.isnull().sum())

print("\n========== ATTRITION DISTRIBUTION ==========")
print(df["Attrition"].value_counts())

print("\n========== DATA TYPES ==========")
print(df.dtypes)

print("\n========== DATASET CHECK COMPLETED ==========")
