/** @type {import('next').NextConfig} */
export default {
  output: 'standalone',
  ...(process.env.NEXT_PUBLIC_BASE_PATH ? { basePath: process.env.NEXT_PUBLIC_BASE_PATH } : {}),
};
