const path = require('path');
const { google } = require('googleapis');
const archiver = require('archiver');
const cron = require('node-cron');

// Parse command line arguments for custom .env file and run mode
const args = process.argv.slice(2);
let envPath = '.env';
let runImmediately = false;

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--env' && args[i + 1]) {
    envPath = args[i + 1];
  } else if (args[i] === '--run-now') {
    runImmediately = true;
  }
}

require('dotenv').config({ path: envPath });

const { MongoClient } = require('mongodb');
const fs = require('fs');

const MONGO_URI = process.env.MONGO_URI;
const DB_NAME = process.env.DB_NAME;
const COLLECTION_NAME = process.env.COLLECTION_NAME;
const GOOGLE_DRIVE_PARENT_FOLDER_ID = process.env.GOOGLE_DRIVE_PARENT_FOLDER_ID;
const CRON_EXPRESSION = process.env.CRON_EXPRESSION || '0 4 * * 1'; // Default: Monday at 4:00 AM

function getTimestamp() {
  const now = new Date();
  return now.toISOString().replace(/T/, '_').replace(/:/g, '-').replace(/\..+/, '');
}

async function authorizeGoogleDrive() {
  const credentials = require('./credentials.json');
  const { client_secret, client_id, redirect_uris } = credentials.installed;
  const oAuth2Client = new google.auth.OAuth2(client_id, client_secret, redirect_uris[0]);
  const token = require('./token.json');
  oAuth2Client.setCredentials(token);
  return oAuth2Client;
}

async function createDriveSubfolder(auth, parentId, folderName) {
  const drive = google.drive({ version: 'v3', auth });

  const fileMetadata = {
    name: folderName,
    mimeType: 'application/vnd.google-apps.folder',
    parents: [parentId],
  };

  const res = await drive.files.create({
    resource: fileMetadata,
    fields: 'id',
  });

  return res.data.id;
}

async function getAllCollections() {
  const client = new MongoClient(MONGO_URI);
  await client.connect();
  const db = client.db(DB_NAME);
  const collections = await db.listCollections().toArray();
  await client.close();
  return collections.map(col => col.name);
}

async function exportCollectionToFile(collectionName, timestamp) {
  const client = new MongoClient(MONGO_URI);
  await client.connect();
  const db = client.db(DB_NAME);
  const collection = db.collection(collectionName);

  const fileName = `${collectionName}-backup-${timestamp}.json`;
  const filePath = path.join(__dirname, 'backups', DB_NAME, timestamp, fileName);
  
  // Use streaming to write data directly to file without loading into memory
  const writeStream = fs.createWriteStream(filePath);
  writeStream.write('[\n');
  
  let isFirst = true;
  const cursor = collection.find({}).batchSize(100); // Process in smaller batches
  
  for await (const doc of cursor) {
    if (!isFirst) {
      writeStream.write(',\n');
    }
    writeStream.write(JSON.stringify(doc, null, 2));
    isFirst = false;
  }
  
  writeStream.write('\n]');
  writeStream.end();
  
  await client.close();
  return filePath;
}

async function zipBackups(zipFilePath, files) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(zipFilePath);
    const archive = archiver('zip', { 
      zlib: { level: 6 } // Reduced compression level for better performance
    });
    
    output.on('close', () => resolve());
    archive.on('error', err => reject(err));
    archive.pipe(output);
    
    // Add files one by one to avoid memory buildup
    for (const file of files) {
      if (fs.existsSync(file)) {
        archive.file(file, { name: path.basename(file) });
      }
    }
    
    archive.finalize();
  });
}

async function uploadToGoogleDrive(filePath, auth, folderId) {
  const drive = google.drive({ version: 'v3', auth });
  const fileMetadata = {
    name: path.basename(filePath),
    parents: [folderId],
    mimeType: 'application/zip',
  };
  const media = {
    mimeType: 'application/zip',
    body: fs.createReadStream(filePath),
  };
  const res = await drive.files.create({
    resource: fileMetadata,
    media,
    fields: 'id, webViewLink',
  });
  console.log('✔ Backup ZIP subido a Drive:', res.data.webViewLink);
}

async function main() {
  try {
    console.log('🔑 Authorizing Google Drive...');
    const auth = await authorizeGoogleDrive();
    const timestamp = getTimestamp();
    console.log('📂 Creating subfolder in Drive...');
    const subfolderId = await createDriveSubfolder(auth, GOOGLE_DRIVE_PARENT_FOLDER_ID, timestamp);
    
    let collectionNames;
    if (COLLECTION_NAME.toLowerCase() === 'all') {
      console.log('🔍 Getting all collections...');
      collectionNames = await getAllCollections();
    } else {
      collectionNames = COLLECTION_NAME.split(',').map(name => name.trim());
    }
    
    console.log('📝 Collections to backup:', collectionNames.join(', '));
    console.log('📂 Creating backup directory...');
    fs.mkdirSync(path.join(__dirname, 'backups', DB_NAME, timestamp), { recursive: true });
    
    const backupFiles = [];
    
    // Process collections one at a time to reduce memory usage
    for (const collectionName of collectionNames) {
      console.log(`📝 Exporting collection: ${collectionName}...`);
      const filePath = await exportCollectionToFile(collectionName, timestamp);
      backupFiles.push(filePath);
      console.log(`✔ Backup file created: ${filePath}`);
      
      // Force garbage collection if available
      if (global.gc) {
        global.gc();
      }
    }
    
    console.log('📂 Zipping backup files...');
    const zipFilePath = path.join(__dirname, 'backups', DB_NAME, `${timestamp}.zip`);
    await zipBackups(zipFilePath, backupFiles);
    
    console.log('📂 Uploading backup to Google Drive...');
    await uploadToGoogleDrive(zipFilePath, auth, subfolderId);
    
    console.log('📂 Deleting individual JSON files...');
    // Delete individual JSON files after zipping
    for (const file of backupFiles) {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
      }
    }
    
    console.log('✅ Backup completed successfully');
  } catch (err) {
    console.error('❌ Error:', err);
  }
}

async function startCronScheduler() {
  console.log('🕐 Starting cron scheduler...');
  console.log(`📅 Backup will run with cron expression: ${CRON_EXPRESSION}`);
  
  // Schedule the backup using the environment variable
  cron.schedule(CRON_EXPRESSION, async () => {
    console.log('⏰ Running scheduled backup...');
    try {
      await main();
    } catch (error) {
      console.error('❌ Scheduled backup failed:', error);
    }
  }, {
    scheduled: true,
    timezone: "America/New_York" // You can change this to your timezone
  });
  
  console.log('✅ Cron scheduler started successfully');
  console.log('💡 Use --run-now flag to run backup immediately');
}

if (runImmediately) {
  console.log('🚀 Running backup immediately...');
  main();
} else {
  startCronScheduler();
}