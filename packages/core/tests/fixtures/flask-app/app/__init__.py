from flask import Flask
from .models import db
from .routes.users import users_bp
from .auth import load_user


def create_app():
    app = Flask(__name__)
    db.init_app(app)
    app.before_request(load_user)
    app.register_blueprint(users_bp, url_prefix="/api/users")
    return app
