from ..models import User, db


class UserService:
    def __init__(self):
        self.session = db.session

    def find(self, user_id):
        user = User.query.get(user_id)
        return self._present(user)

    def _present(self, user):
        return user.to_dict() if user else None

    def create(self, email):
        user = User(email=email)
        self.session.add(user)
        self.session.commit()
        return user.to_dict()
