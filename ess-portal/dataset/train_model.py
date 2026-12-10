
import pandas as pd
import joblib

from pathlib import Path
from sklearn.model_selection import train_test_split
from sklearn.compose import ColumnTransformer
from sklearn.preprocessing import OneHotEncoder
from sklearn.pipeline import Pipeline
from sklearn.tree import DecisionTreeClassifier
from sklearn.metrics import (
    accuracy_score,
    precision_score,
    recall_score,
    f1_score,
    classification_report,
    confusion_matrix
)

# =====================================
# 1. LOAD CLEANED DATASET
# =====================================

folder = Path(__file__).parent

df = pd.read_csv(folder / "cleaned_employee_data.csv")

print("Dataset loaded:", df.shape)


# =====================================
# 2. SEPARATE FEATURES AND TARGET
# =====================================

X = df.drop(columns=["Attrition"])
y = df["Attrition"].map({
    "No": 0,
    "Yes": 1
})

if y.isnull().any():
    raise ValueError("Invalid Attrition values found.")

categorical_features = [
    "BusinessTravel",
    "Department",
    "OverTime"
]

numerical_features = [
    col for col in X.columns
    if col not in categorical_features
]


# =====================================
# 3. DATA PREPROCESSING
# =====================================

preprocessor = ColumnTransformer(
    transformers=[
        (
            "categorical",
            OneHotEncoder(handle_unknown="ignore"),
            categorical_features
        ),
        (
            "numerical",
            "passthrough",
            numerical_features
        )
    ]
)


# =====================================
# 4. SPLIT TRAINING AND TESTING DATA
# =====================================

X_train, X_test, y_train, y_test = train_test_split(
    X,
    y,
    test_size=0.20,
    random_state=42,
    stratify=y
)

print("\nTraining records:", len(X_train))
print("Testing records:", len(X_test))


# =====================================
# 5. BUILD DECISION TREE MODEL
# =====================================

model = Pipeline([
    ("preprocessing", preprocessor),

    ("classifier", DecisionTreeClassifier(
        criterion="gini",
        max_depth=5,
        min_samples_split=10,
        min_samples_leaf=5,
        class_weight="balanced",
        random_state=42
    ))
])


# =====================================
# 6. TRAIN MODEL
# =====================================

print("\nTraining Decision Tree Model...")

model.fit(X_train, y_train)

print("Model training completed!")


# =====================================
# 7. MODEL EVALUATION
# =====================================

y_pred = model.predict(X_test)

accuracy = accuracy_score(y_test, y_pred)
precision = precision_score(y_test, y_pred, zero_division=0)
recall = recall_score(y_test, y_pred, zero_division=0)
f1 = f1_score(y_test, y_pred, zero_division=0)

print("\n========== MODEL EVALUATION ==========")

print(f"Accuracy:  {accuracy * 100:.2f}%")
print(f"Precision: {precision * 100:.2f}%")
print(f"Recall:    {recall * 100:.2f}%")
print(f"F1 Score:  {f1 * 100:.2f}%")

print("\nClassification Report:")
print(classification_report(
    y_test,
    y_pred,
    target_names=["No Attrition", "Attrition"]
))

print("\nConfusion Matrix:")
print(confusion_matrix(y_test, y_pred))


# =====================================
# 7b. SAVE METRICS FOR THE HR PORTAL (model_metrics.json)
# =====================================
import json
from datetime import datetime

cm = confusion_matrix(y_test, y_pred)
tn, fp, fn, tp = [int(v) for v in cm.ravel()]

# Feature importance, merged back to the original column names
feature_names = model.named_steps["preprocessing"].get_feature_names_out()
importances = model.named_steps["classifier"].feature_importances_
merged = {}
for name, value in zip(feature_names, importances):
    clean = name.split("__", 1)[1]
    if name.startswith("categorical__"):
        clean = clean.rsplit("_", 1)[0] if clean.split("_")[0] in categorical_features else clean
        for col in categorical_features:
            if clean.startswith(col):
                clean = col
                break
    merged[clean] = merged.get(clean, 0.0) + float(value)
top_features = sorted(
    [{"feature": k, "importance": round(v, 4)} for k, v in merged.items() if v > 0],
    key=lambda item: -item["importance"]
)

metrics = {
    "model": "Decision Tree (max_depth=5, class_weight=balanced)",
    "trained_at": datetime.now().strftime("%Y-%m-%d %H:%M"),
    "training_records": int(len(X_train)),
    "testing_records": int(len(X_test)),
    "attrition_rate_in_data": round(float(y.mean()) * 100, 2),
    "accuracy": round(float(accuracy) * 100, 2),
    "precision": round(float(precision) * 100, 2),
    "recall": round(float(recall) * 100, 2),
    "f1": round(float(f1) * 100, 2),
    "confusion_matrix": {"tn": tn, "fp": fp, "fn": fn, "tp": tp},
    "top_features": top_features[:8]
}
with open(folder / "model_metrics.json", "w", encoding="utf-8") as f:
    json.dump(metrics, f, indent=2)
print("Metrics saved to model_metrics.json")


# =====================================
# 8. SAVE TRAINED MODEL
# =====================================

model_path = folder / "turnover_model.pkl"

joblib.dump(model, model_path)

print("\n========== MODEL SAVED ==========")
print("Model location:", model_path)
print("Decision Tree training completed!")
