import { execSync } from 'child_process';
import { existsSync, unlinkSync } from 'fs';
import { resolve } from 'path';

const TEST_DATABASE_URL = 'file:./prisma/test.db';

export default async function setup() {
  process.env.DATABASE_URL = TEST_DATABASE_URL;

  const projectRoot = resolve(__dirname, '..', '..');
  const dbPath = resolve(projectRoot, 'prisma', 'test.db');
  
  if (existsSync(dbPath)) {
    try {
      unlinkSync(dbPath);
    } catch (e) {
      console.log('Could not remove existing test database, continuing anyway');
    }
  }

  try {
    console.log('Setting up test database...');
    execSync('npx prisma db push --skip-generate', {
      cwd: projectRoot,
      env: {
        ...process.env,
        DATABASE_URL: TEST_DATABASE_URL
      },
      stdio: 'inherit'
    });
    console.log('Test database setup complete');
  } catch (error) {
    console.error('Failed to setup test database:', error);
    throw error;
  }
}
