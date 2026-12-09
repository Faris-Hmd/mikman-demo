const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const outputPath = path.join(rootDir, 'deployment-info.json');
const distOutputPath = path.join(distDir, 'deployment-info.json');

try {
  const commitHash = execSync('git rev-parse HEAD', { cwd: rootDir, stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim();
  const commitShort = execSync('git rev-parse --short HEAD', { cwd: rootDir, stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim();
  const commitMessage = execSync('git log -1 --pretty=%s', { cwd: rootDir, stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim();
  const commitAuthor = execSync('git log -1 --pretty=%an', { cwd: rootDir, stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim();
  const commitDate = execSync('git log -1 --pretty=%cd --date=iso', { cwd: rootDir, stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim();
  const rawCommits = execSync('git log -n 5 --pretty=format:"%h|%an|%ad|%s" --date=short', { cwd: rootDir, stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim();
  
  const recentCommits = rawCommits.split('\n').filter(Boolean).map(line => {
    const parts = line.split('|');
    return {
      hash: parts[0],
      author: parts[1],
      date: parts[2],
      message: parts.slice(3).join('|')
    };
  });

  const deployInfo = {
    deployedAt: new Date().toISOString(),
    commitHash,
    commitShort,
    commitMessage,
    commitAuthor,
    commitDate,
    recentCommits
  };

  fs.writeFileSync(outputPath, JSON.stringify(deployInfo, null, 2));
  if (fs.existsSync(distDir)) {
    fs.writeFileSync(distOutputPath, JSON.stringify(deployInfo, null, 2));
  }
  console.log('✅ Generated deployment-info.json successfully');
} catch (e) {
  if (!fs.existsSync(outputPath)) {
    console.warn('⚠️ Could not generate deployment-info.json:', e.message);
  }
}
