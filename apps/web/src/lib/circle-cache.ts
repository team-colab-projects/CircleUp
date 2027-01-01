const prefix = 'circleup.data.v1.';
export const webCircleStorage = {
  read: (user: string) => localStorage.getItem(prefix + user),
  write: (user: string, value: string) => { localStorage.setItem(prefix + user, value); },
  remove: (user: string) => { localStorage.removeItem(prefix + user); },
};
