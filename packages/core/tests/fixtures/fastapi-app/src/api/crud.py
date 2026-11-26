def get_item(db, item_id):
    return db.query("Item").get(item_id)


def save(db, item):
    db.add(item)
    return item
