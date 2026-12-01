const os = require('os');
const PORT = process.env.PORT || 4000;
const list = [];
for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
  for (const a of addrs || []) {
    if (a.family === 'IPv4' && !a.internal) list.push({ name, address: a.address });
  }
}
console.log('');
console.log('  Server addresses for clients:');
if (!list.length) console.log('   [No LAN address found. Check network cable or WiFi]');
list.forEach((x, i) => console.log('   ' + (i + 1) + '. http://' + x.address + ':' + PORT + '   (' + x.name + ')'));
console.log('');
