export async function loadUser(id) {
  const res = await fetch(`/api/users/${id}`);
  return res.json();
}
