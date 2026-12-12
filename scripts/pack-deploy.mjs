// Creates deploy/takefive-deploy.tar.gz from the last commit (no .env, certificates or node_modules)
// and prints the upload commands.   Usage:  pnpm pack:deploy [server-ip]
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';

const server = process.argv[2] || '<server-ip>';
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
if (git('status', '--porcelain', '--untracked-files=no')) {
  console.warn('⚠ There are uncommitted changes; they will NOT be included. Commit first.\n');
}
const out = 'deploy/takefive-deploy.tar.gz';
git('archive', '--format=tar.gz', '-o', out, 'HEAD');
const mb = (statSync(out).size / 1048576).toFixed(1);
console.log(`✔ Created ${out} (${mb} MB) from commit ${git('rev-parse', '--short', 'HEAD')}\n`);
console.log('Upload it to the server:');
console.log(`  scp ${out} root@${server}:/root/\n`);
console.log('First time, on the server:');
console.log('  mkdir -p /opt/takefive/app && tar -xzf /root/takefive-deploy.tar.gz -C /opt/takefive/app && bash /opt/takefive/app/deploy/setup.sh\n');
console.log('Later updates, on the server:');
console.log('  tf update /root/takefive-deploy.tar.gz');
