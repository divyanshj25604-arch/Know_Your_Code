from functools import wraps
from flask import g, request, abort


def load_user():
    g.user = request.headers.get("X-User")


def login_required(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not g.user:
            abort(401)
        return fn(*args, **kwargs)
    return wrapper
