
from flask import Flask, request, jsonify
import pandas as pd
import joblib
import numpy as np
from pathlib import Path

app = Flask(__name__)

# Load trained AI model
folder = Path(__file__).parent
model = joblib.load(folder / "turnover_model.pkl")


@app.route("/", methods=["GET"])
def home():
    return jsonify({
        "message": "PeopleHub Turnover Prediction API is running"
    })


def explain_prediction(input_data):
    """
    Extract the actual Decision Tree path used for this prediction.
    This explains the model's route, not causal reasons for resignation.
    """

    preprocessor = model.named_steps["preprocessing"]
    classifier = model.named_steps["classifier"]

    # Transform employee data using the same preprocessing as training
    transformed_data = preprocessor.transform(input_data)

    # Get transformed feature names
    feature_names = preprocessor.get_feature_names_out()

    # Find the actual decision path
    path = classifier.decision_path(transformed_data)
    leaf_id = classifier.apply(transformed_data)[0]

    node_ids = path.indices

    tree = classifier.tree_

    reasons = []
    decision_path = []

    # Get transformed values for this employee
    if hasattr(transformed_data, "toarray"):
        values = transformed_data.toarray()[0]
    else:
        values = np.asarray(transformed_data)[0]

    for node_id in node_ids:

        # Skip the leaf node because it has no split condition
        if node_id == leaf_id:
            continue

        feature_index = tree.feature[node_id]
        threshold = tree.threshold[node_id]

        feature_name = str(feature_names[feature_index])
        actual_value = float(values[feature_index])

        went_left = actual_value <= threshold

        # Identify categorical one-hot features
        clean_name = feature_name

        if clean_name.startswith("categorical__"):
            clean_name = clean_name.replace("categorical__", "")

            if "_" in clean_name:
                original_feature, category = clean_name.split("_", 1)

                if actual_value >= 0.5:
                    description = (
                        f"{original_feature} = {category}"
                    )
                else:
                    description = (
                        f"{original_feature} is not {category}"
                    )

            else:
                description = clean_name

        else:
            clean_name = clean_name.replace("numerical__", "")

            operator = "<=" if went_left else ">"

            description = (
                f"{clean_name} = {actual_value:g}; "
                f"model rule: {clean_name} {operator} {threshold:.2f}"
            )

        reasons.append(description)

        decision_path.append({
            "feature": feature_name,
            "employee_value": actual_value,
            "threshold": round(float(threshold), 4),
            "condition": "<=" if went_left else ">",
            "branch": "left" if went_left else "right"
        })

    return reasons, decision_path


@app.route("/predict", methods=["POST"])
def predict():

    try:
        data = request.get_json()

        if not data:
            return jsonify({
                "error": "No input data provided"
            }), 400

        input_data = pd.DataFrame([data])

        # Generate prediction
        prediction = int(model.predict(input_data)[0])

        # Get probability for Attrition = Yes using actual class labels
        probabilities = model.predict_proba(input_data)[0]
        classes = model.named_steps["classifier"].classes_

        yes_index = list(classes).index(1)
        yes_probability = float(probabilities[yes_index])

        # Explain the actual decision path
        reasons, decision_path = explain_prediction(input_data)

        return jsonify({
            "prediction": "Yes" if prediction == 1 else "No",
            "risk_score": round(yes_probability * 100, 2),
            "reasons": reasons,
            "decision_path": decision_path
        })

    except Exception as e:
        app.logger.exception("Prediction error")
        return jsonify({
            "error": str(e)
        }), 400


if __name__ == "__main__":
    app.run(
        host="127.0.0.1",
        port=5000,
        debug=True
    )
