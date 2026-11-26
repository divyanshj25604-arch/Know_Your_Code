from fastapi import APIRouter, Depends
from api.db import get_db
from api.schemas import Item
from api import crud

router = APIRouter(prefix="/items")


@router.get("/{item_id}")
async def read_item(item_id: int, db=Depends(get_db)):
    return crud.get_item(db, item_id)


@router.post("/")
async def create_item(item: Item, db=Depends(get_db)):
    return [crud.save(db, i) for i in [item]]
