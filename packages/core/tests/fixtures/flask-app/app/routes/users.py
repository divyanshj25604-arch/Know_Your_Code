from flask import Blueprint, jsonify, request
from ..auth import login_required
from ..services.user_service import UserService

users_bp = Blueprint("users", __name__)
service = UserService()


@users_bp.route("/<int:user_id>", methods=["GET"])
@login_required
def get_user(user_id):
    data = service.find(user_id)
    return jsonify(data)


@users_bp.post("/")
def create_user():
    payload = request.get_json()
    try:
        return jsonify(service.create(payload["email"])), 201
    except KeyError:
        return jsonify({"error": "email required"}), 400
