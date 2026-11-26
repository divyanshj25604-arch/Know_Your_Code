import { findUser, saveUser } from './services';

export async function getUser(req: { params: { id: string } }) {
  return findUser(req.params.id);
}

export async function createUser(req: { body: { email: string } }) {
  return saveUser(req.body.email);
}
