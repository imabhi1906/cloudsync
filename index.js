const { app, BrowserWindow, ipcMain, dialog } = require('electron')

const express = require('express')

const appExpress = express()
const fs = require('fs')
const { google } = require('googleapis')
const multer = require('multer')

// Add JSON body parser middleware
appExpress.use(express.json())

const path = require('path')
const { arrayBuffer } = require('stream/consumers')

// Serve static files from the root directory
appExpress.use(express.static(__dirname))

const SCOPES = [
    'https://www.googleapis.com/auth/drive',
    'https://www.googleapis.com/auth/drive.file',
    'https://www.googleapis.com/auth/drive.metadata',
    'https://www.googleapis.com/auth/drive.appdata',
    'https://www.googleapis.com/auth/drive.photos.readonly'
]

const TOKEN_PATH = path.join(__dirname, "token.json")

const CREDENTIALS_PATH = path.join(__dirname, "credentials.json")

let mainWindow

const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadDir = path.join(__dirname, 'uploads');
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
        }
        cb(null, uploadDir);
    },
    filename: function (req, file, cb) {
        cb(null, file.originalname);
    }
});

const upload = multer({ storage: storage })

appExpress.use('/uploads', express.static(path.join(__dirname, 'uploads')));

const credentials = require(CREDENTIALS_PATH)
const { client_secret, client_id, redirect_uris } = credentials.installed
const oAuth2Client = new google.auth.OAuth2(
    client_id,
    client_secret,
    redirect_uris[0]
)

console.log(oAuth2Client)

appExpress.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, "index.html"))
})

appExpress.get('/form', (req, res) => {
    res.sendFile(path.join(__dirname, "drive.html"))
})

// Initialize folder watchers map
let folderWatchers = new Map();

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 800,
        height: 600,
        icon: path.join(__dirname, 'assets', 'Logo.png'),
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false // I have added this line so I have erased the empty line 50.
        }
    })

    const tokenFileExist = fs.existsSync(TOKEN_PATH)

    if (tokenFileExist) {
        const token = JSON.parse(fs.readFileSync(TOKEN_PATH, "utf-8"));
        oAuth2Client.setCredentials(token)

        oAuth2Client.on('tokens', (newToken) => {
            if (newToken.refresh_token) {
                //save the new refresh token to the token file
                token.refresh_token = newToken.refresh_token;
                fs.writeFileSync(TOKEN_PATH, JSON.stringify(token));
            }
        });

        mainWindow.loadURL("http://localhost:3000/form")
    }
    else {
        mainWindow.loadURL("http://localhost:3000/") //if the token doesn't exist the app will open the index.html

    }


    mainWindow.on('closed', () => {
        mainWindow = null
    })
}

function authorize() {
    const authUrl = oAuth2Client.generateAuthUrl({
        access_type: "offline",
        scope: SCOPES
    })

    const authWindow = new BrowserWindow({
        width: 800,
        height: 600,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false
        }
    })

    authWindow.loadURL(authUrl)

    authWindow.webContents.on('will-redirect', (event, url) => {
        const queryParams = new URL(url).searchParams
        const code = queryParams.get('code')

        if (code) {
            oAuth2Client.getToken(code, (err, token) => {
                console.log(token)

                oAuth2Client.setCredentials(token)

                oAuth2Client.on('tokens', (newToken) => {
                    if (newToken.refresh_token) {
                        token.refresh_token = newToken.refresh_token
                        fs.writeFileSync(TOKEN_PATH, JSON.stringify(token))
                    }
                })

                fs.writeFile(TOKEN_PATH, JSON.stringify(token), (err) => {
                    console.log("Access token is stored in token.json file")
                })

                authWindow.close()

                mainWindow.loadURL('http://localhost:3000/form')
            });
        }
    });
}

appExpress.post('/upload', upload.array('files'), async (req, res) => {
    if (!oAuth2Client.credentials) {
        return res.status(401).json({ error: "Authorization required. Please Authorize the app first." });
    }

    const drive = google.drive({ version: 'v3', auth: oAuth2Client });
    const uploadedFiles = [];
    const localPath = req.body.localPath;
    const isFolderUpload = req.body.isFolderUpload === 'true';
    const folderName = req.body.folderName;
    const parentFolderId = req.body.parentFolderId;

    try {
        if (isFolderUpload && folderName) {
            // Create the main folder in Google Drive
            const folderMetadata = {
                name: folderName,
                mimeType: 'application/vnd.google-apps.folder',
                parents: [parentFolderId]
            };

            const folderResponse = await drive.files.create({
                resource: folderMetadata,
                fields: 'id'
            });

            const folderId = folderResponse.data.id;
            uploadedFiles.push({
                id: folderId,
                name: folderName,
                mimeType: 'application/vnd.google-apps.folder',
                isFolder: true
            });

            // Process each file in the folder
            for (const file of req.files) {
                const relativePath = file.originalname;
                const pathParts = relativePath.split('/');
                let currentParentId = folderId;

                // Create subfolders if needed
                for (let i = 0; i < pathParts.length - 1; i++) {
                    const subfolderName = pathParts[i];

                    // Check if subfolder already exists
                    const existingFolder = await drive.files.list({
                        q: `name = '${subfolderName}' and mimeType = 'application/vnd.google-apps.folder' and '${currentParentId}' in parents and trashed = false`,
                        fields: 'files(id, name)'
                    });

                    if (existingFolder.data.files.length > 0) {
                        currentParentId = existingFolder.data.files[0].id;
                    } else {
                        // Create new subfolder
                        const subfolderMetadata = {
                            name: subfolderName,
                            mimeType: 'application/vnd.google-apps.folder',
                            parents: [currentParentId]
                        };

                        const subfolderResponse = await drive.files.create({
                            resource: subfolderMetadata,
                            fields: 'id'
                        });

                        currentParentId = subfolderResponse.data.id;
                    }
                }

                // Upload the file to the correct folder
                const fileName = pathParts[pathParts.length - 1];
                const fileMetadata = {
                    name: fileName,
                    parents: [currentParentId]
                };

                const media = {
                    mimeType: file.mimetype,
                    body: fs.createReadStream(file.path)
                };

                const response = await drive.files.create({
                    resource: fileMetadata,
                    media: media,
                    fields: 'id, name, mimeType, size, webViewLink'
                });

                uploadedFiles.push({
                    id: response.data.id,
                    name: response.data.name,
                    mimeType: response.data.mimeType,
                    size: response.data.size,
                    webViewLink: response.data.webViewLink,
                    path: relativePath
                });

                // If localPath is provided, save the file locally with the same structure
                if (localPath) {
                    const localFilePath = path.join(localPath, relativePath);
                    const localDir = path.dirname(localFilePath);
                    if (!fs.existsSync(localDir)) {
                        fs.mkdirSync(localDir, { recursive: true });
                    }
                    fs.copyFileSync(file.path, localFilePath);
                }

                // Clean up the uploaded file
                fs.unlinkSync(file.path);
            }
        } else {
            // Handle single file uploads
            for (const file of req.files) {
                const fileMetadata = {
                    name: file.originalname,
                    parents: [parentFolderId]
                };

                const media = {
                    mimeType: file.mimetype,
                    body: fs.createReadStream(file.path)
                };

                const response = await drive.files.create({
                    resource: fileMetadata,
                    media: media,
                    fields: 'id, name, mimeType, size, webViewLink'
                });

                uploadedFiles.push({
                    id: response.data.id,
                    name: response.data.name,
                    mimeType: response.data.mimeType,
                    size: response.data.size,
                    webViewLink: response.data.webViewLink
                });

                // If localPath is provided, save the file locally
                if (localPath) {
                    const localFilePath = path.join(localPath, file.originalname);
                    fs.copyFileSync(file.path, localFilePath);
                }

                // Clean up the uploaded file
                fs.unlinkSync(file.path);
            }
        }

        res.json({
            success: true,
            message: "Files uploaded and synced successfully",
            files: uploadedFiles
        });
    } catch (error) {
        console.error('Upload error:', error);
        res.status(500).json({
            success: false,
            error: error.message || "Failed to upload files"
        });
    }
});

// Modified files endpoint to list files from a specific folder
appExpress.get('/files', async (req, res) => {
    if (!oAuth2Client.credentials) {
        return res.status(401).json({ error: "Authorization required. Please Authorize the app first." });
    }

    const drive = google.drive({ version: 'v3', auth: oAuth2Client });
    const folderId = req.query.folderId;

    try {
        const query = folderId ? `'${folderId}' in parents` : '';
        const response = await drive.files.list({
            q: query,
            pageSize: 100,
            fields: 'files(id, name, mimeType, webViewLink)',
            orderBy: 'createdTime desc'
        });

        res.json(response.data.files);
    } catch (error) {
        console.error('Error fetching files:', error);
        res.status(500).json({ error: "Failed to fetch files" });
    }
});

appExpress.post('/logout', (req, res) => {
    try {
        // Clear the OAuth2 client credentials
        oAuth2Client.setCredentials({});

        // Delete the token file if it exists
        if (fs.existsSync(TOKEN_PATH)) {
            fs.unlinkSync(TOKEN_PATH);
        }

        // Send success response and redirect to index page
        res.status(200).json({ success: true, message: 'Logged out successfully' });
    } catch (error) {
        console.error('Logout error:', error);
        res.status(500).json({ success: false, error: 'Failed to logout' });
    }
});

// Add endpoint to get folder path
appExpress.get('/folder-path', async (req, res) => {
    if (!oAuth2Client.credentials) {
        return res.status(401).json({ error: "Authorization required" });
    }

    const drive = google.drive({ version: 'v3', auth: oAuth2Client });
    const folderId = req.query.folderId;
    const path = [];

    try {
        let currentId = folderId;
        while (currentId !== 'root') {
            const response = await drive.files.get({
                fileId: currentId,
                fields: 'id, name, parents'
            });

            path.unshift({
                id: response.data.id,
                name: response.data.name
            });

            currentId = response.data.parents[0];
        }

        res.json(path);
    } catch (error) {
        console.error('Error getting folder path:', error);
        res.status(500).json({ error: "Failed to get folder path" });
    }
});

// Add endpoint to get folder name
appExpress.get('/folder-name', async (req, res) => {
    if (!oAuth2Client.credentials) {
        return res.status(401).json({ error: "Authorization required" });
    }

    const drive = google.drive({ version: 'v3', auth: oAuth2Client });
    const folderId = req.query.folderId;

    try {
        if (folderId === 'root') {
            return res.json({ name: '' });
        }

        const response = await drive.files.get({
            fileId: folderId,
            fields: 'name'
        });

        res.json({ name: response.data.name });
    } catch (error) {
        console.error('Error fetching folder name:', error);
        res.status(500).json({ error: "Failed to fetch folder name" });
    }
});

// Add local files endpoint
appExpress.get('/local-files', (req, res) => {
    const path = req.query.path || '/';
    const absolutePath = path === '/' ? process.env.HOME || process.env.USERPROFILE : path;

    try {
        const files = fs.readdirSync(absolutePath).map(file => {
            const filePath = path === '/' ? `${absolutePath}/${file}` : `${absolutePath}/${file}`;
            const stats = fs.statSync(filePath);

            return {
                name: file,
                path: filePath,
                isDirectory: stats.isDirectory(),
                size: stats.size,
                modified: stats.mtime
            };
        });

        // Sort: directories first, then files alphabetically
        files.sort((a, b) => {
            if (a.isDirectory && !b.isDirectory) return -1;
            if (!a.isDirectory && b.isDirectory) return 1;
            return a.name.localeCompare(b.name);
        });

        res.json(files);
    } catch (error) {
        console.error('Error reading directory:', error);
        res.status(500).json({ error: 'Failed to read directory' });
    }
});

// Add device detection endpoint
appExpress.get('/detect-devices', (req, res) => {
    try {
        const devices = [];

        // Get mounted drives
        const drives = require('drivelist');
        drives.list((error, driveList) => {
            if (error) {
                console.error('Error listing drives:', error);
                return res.status(500).json({ error: 'Failed to detect devices' });
            }

            // First, check for devices in /media directory (common for Linux)
            const mediaPath = '/media/' + process.env.USER;
            if (require('fs').existsSync(mediaPath)) {
                const mediaDevices = require('fs').readdirSync(mediaPath);
                mediaDevices.forEach(deviceName => {
                    const devicePath = mediaPath + '/' + deviceName;
                    const stats = require('fs').statSync(devicePath);
                    if (stats.isDirectory()) {
                        devices.push({
                            name: deviceName,
                            path: devicePath,
                            type: 'usb',
                            size: 'Unknown',
                            isRemovable: true,
                            isUSB: true,
                            mountpoint: devicePath
                        });
                    }
                });
            }

            // Then check for devices in /run/media directory (alternative Linux mount point)
            const runMediaPath = '/run/media/' + process.env.USER;
            if (require('fs').existsSync(runMediaPath)) {
                const runMediaDevices = require('fs').readdirSync(runMediaPath);
                runMediaDevices.forEach(deviceName => {
                    const devicePath = runMediaPath + '/' + deviceName;
                    if (!devices.some(d => d.path === devicePath)) {
                        const stats = require('fs').statSync(devicePath);
                        if (stats.isDirectory()) {
                            devices.push({
                                name: deviceName,
                                path: devicePath,
                                type: 'usb',
                                size: 'Unknown',
                                isRemovable: true,
                                isUSB: true,
                                mountpoint: devicePath
                            });
                        }
                    }
                });
            }

            // Finally, check drivelist for additional devices
            driveList.forEach(drive => {
                // Check if the drive is removable or has mountpoints
                if (drive.isRemovable || (drive.mountpoints && drive.mountpoints.length > 0)) {
                    const mountpoint = drive.mountpoints[0];
                    if (mountpoint && mountpoint.path) {
                        // Skip if we already have this device from /media or /run/media
                        if (!devices.some(d => d.path === mountpoint.path)) {
                            const device = {
                                name: drive.description || 'Removable Drive',
                                path: mountpoint.path,
                                type: drive.isRemovable ? 'usb' : 'ssd',
                                size: formatBytes(drive.size),
                                isRemovable: drive.isRemovable,
                                isUSB: drive.isUSB,
                                mountpoint: mountpoint.path
                            };

                            // Only add if it's a valid removable drive
                            if (device.isRemovable && device.mountpoint) {
                                devices.push(device);
                            }
                        }
                    }
                }
            });

            // Log detected devices for debugging
            console.log('Detected devices:', devices);

            res.json(devices);
        });
    } catch (error) {
        console.error('Error detecting devices:', error);
        res.status(500).json({ error: 'Failed to detect devices' });
    }
});

// Helper function to format bytes
function formatBytes(bytes) {
    if (!bytes || bytes === 0) return 'Unknown';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

// Add paste endpoint
appExpress.post('/paste', (req, res) => {
    const { sourcePath, destinationPath, isCut } = req.body;
    if (!sourcePath || !destinationPath) {
        return res.status(400).json({ success: false, error: 'Source and destination paths are required' });
    }

    try {
        // Convert paths to absolute paths if they're special paths
        let absoluteSourcePath = sourcePath;
        let absoluteDestPath = destinationPath;

        // Handle source path
        if (sourcePath.startsWith('/')) {
            switch (sourcePath) {
                case '/Downloads':
                    absoluteSourcePath = process.env.HOME + '/Downloads';
                    break;
                case '/Desktop':
                    absoluteSourcePath = process.env.HOME + '/Desktop';
                    break;
                case '/Documents':
                    absoluteSourcePath = process.env.HOME + '/Documents';
                    break;
                case '/':
                    absoluteSourcePath = process.env.HOME;
                    break;
                default:
                    const sourceParts = sourcePath.split('/').filter(Boolean);
                    if (sourceParts[0] === 'Downloads' || sourceParts[0] === 'Desktop' || sourceParts[0] === 'Documents') {
                        absoluteSourcePath = process.env.HOME + sourcePath;
                    }
            }
        }

        // Handle destination path
        if (destinationPath.startsWith('/')) {
            switch (destinationPath) {
                case '/Downloads':
                    absoluteDestPath = process.env.HOME + '/Downloads';
                    break;
                case '/Desktop':
                    absoluteDestPath = process.env.HOME + '/Desktop';
                    break;
                case '/Documents':
                    absoluteDestPath = process.env.HOME + '/Documents';
                    break;
                case '/':
                    absoluteDestPath = process.env.HOME;
                    break;
                default:
                    const destParts = destinationPath.split('/').filter(Boolean);
                    if (destParts[0] === 'Downloads' || destParts[0] === 'Desktop' || destParts[0] === 'Documents') {
                        absoluteDestPath = process.env.HOME + destinationPath;
                    }
            }
        }

        // Check if source exists
        if (!fs.existsSync(absoluteSourcePath)) {
            return res.status(400).json({ success: false, error: 'Source file/folder does not exist' });
        }

        // Check if destination already exists
        if (fs.existsSync(absoluteDestPath)) {
            return res.status(400).json({ success: false, error: 'A file/folder with this name already exists' });
        }

        // Copy or move the file/folder
        if (isCut) {
            fs.renameSync(absoluteSourcePath, absoluteDestPath);
        } else {
            const copyRecursive = (src, dest) => {
                const stats = fs.statSync(src);
                if (stats.isDirectory()) {
                    fs.mkdirSync(dest, { recursive: true });
                    fs.readdirSync(src).forEach(file => {
                        copyRecursive(path.join(src, file), path.join(dest, file));
                    });
                } else {
                    fs.copyFileSync(src, dest);
                }
            };
            copyRecursive(absoluteSourcePath, absoluteDestPath);
        }

        res.json({ success: true, message: isCut ? 'File moved successfully' : 'File copied successfully' });
    } catch (error) {
        console.error('Error pasting file:', error);
        res.status(500).json({ success: false, error: 'Failed to paste file' });
    }
});

// Fix create-folder endpoint
appExpress.post('/create-folder', (req, res) => {
    const { path: folderPath } = req.body;
    if (!folderPath) {
        return res.status(400).json({ success: false, error: 'Path is required' });
    }

    try {
        // Convert path to absolute path if it's a special path
        let absolutePath = folderPath;
        if (folderPath.startsWith('/')) {
            switch (folderPath) {
                case '/Downloads':
                    absolutePath = process.env.HOME + '/Downloads';
                    break;
                case '/Desktop':
                    absolutePath = process.env.HOME + '/Desktop';
                    break;
                case '/Documents':
                    absolutePath = process.env.HOME + '/Documents';
                    break;
                case '/':
                    absolutePath = process.env.HOME;
                    break;
                default:
                    // Handle nested paths
                    const parts = folderPath.split('/').filter(Boolean);
                    if (parts[0] === 'Downloads' || parts[0] === 'Desktop' || parts[0] === 'Documents') {
                        absolutePath = process.env.HOME + folderPath;
                    }
            }
        }

        // Check if the parent directory exists
        const parentDir = absolutePath.substring(0, absolutePath.lastIndexOf('/'));
        if (!fs.existsSync(parentDir)) {
            return res.status(400).json({ success: false, error: 'Parent directory does not exist' });
        }

        // Check if the folder already exists
        if (fs.existsSync(absolutePath)) {
            return res.status(400).json({ success: false, error: 'Folder already exists' });
        }

        // Create the folder
        fs.mkdirSync(absolutePath, { recursive: true });
        res.json({ success: true, message: 'Folder created successfully' });
    } catch (error) {
        console.error('Error creating folder:', error);
        res.status(500).json({ success: false, error: 'Failed to create folder' });
    }
});

// Add create file endpoint
appExpress.post('/create-file', (req, res) => {
    const { path } = req.body;
    if (!path) {
        return res.status(400).json({ success: false, error: 'Path is required' });
    }

    try {
        // Convert path to absolute path if it's a special path
        let absolutePath = path;
        if (path.startsWith('/')) {
            switch (path) {
                case '/Downloads':
                    absolutePath = process.env.HOME + '/Downloads';
                    break;
                case '/Desktop':
                    absolutePath = process.env.HOME + '/Desktop';
                    break;
                case '/Documents':
                    absolutePath = process.env.HOME + '/Documents';
                    break;
                case '/':
                    absolutePath = process.env.HOME;
                    break;
                default:
                    // Handle nested paths
                    const parts = path.split('/').filter(Boolean);
                    if (parts[0] === 'Downloads' || parts[0] === 'Desktop' || parts[0] === 'Documents') {
                        absolutePath = process.env.HOME + path;
                    }
            }
        }

        if (!fs.existsSync(absolutePath)) {
            fs.writeFileSync(absolutePath, '', 'utf8');
            res.json({ success: true, message: 'File created successfully' });
        } else {
            res.status(400).json({ success: false, error: 'File already exists' });
        }
    } catch (error) {
        console.error('Error creating file:', error);
        res.status(500).json({ success: false, error: 'Failed to create file' });
    }
});

// Add file info endpoint
appExpress.get('/file-info', (req, res) => {
    const path = req.query.path;
    if (!path) {
        return res.status(400).json({ error: 'Path is required' });
    }

    try {
        const stats = fs.statSync(path);
        res.json({
            name: require('path').basename(path),
            path: path,
            isDirectory: stats.isDirectory(),
            size: stats.size,
            created: stats.birthtime,
            modified: stats.mtime
        });
    } catch (error) {
        console.error('Error getting file info:', error);
        res.status(500).json({ error: 'Failed to get file info' });
    }
});

// Fix rename endpoint
appExpress.post('/rename', (req, res) => {
    const { oldPath, newName } = req.body;
    if (!oldPath || !newName) {
        return res.status(400).json({ success: false, error: 'Old path and new name are required' });
    }

    try {
        // Convert path to absolute path if it's a special path
        let absoluteOldPath = oldPath;
        if (oldPath.startsWith('/')) {
            switch (oldPath) {
                case '/Downloads':
                    absoluteOldPath = process.env.HOME + '/Downloads';
                    break;
                case '/Desktop':
                    absoluteOldPath = process.env.HOME + '/Desktop';
                    break;
                case '/Documents':
                    absoluteOldPath = process.env.HOME + '/Documents';
                    break;
                case '/':
                    absoluteOldPath = process.env.HOME;
                    break;
                default:
                    // Handle nested paths
                    const parts = oldPath.split('/').filter(Boolean);
                    if (parts[0] === 'Downloads' || parts[0] === 'Desktop' || parts[0] === 'Documents') {
                        absoluteOldPath = process.env.HOME + oldPath;
                    }
            }
        }

        // Get the directory path and construct new path
        const dirPath = path.dirname(absoluteOldPath);
        const newPath = path.join(dirPath, newName);

        // Check if the new name already exists
        if (fs.existsSync(newPath)) {
            return res.status(400).json({ success: false, error: 'A file or folder with this name already exists' });
        }

        // Rename the file/folder
        fs.renameSync(absoluteOldPath, newPath);
        res.json({ success: true, message: 'File renamed successfully' });
    } catch (error) {
        console.error('Error renaming file:', error);
        res.status(500).json({ success: false, error: 'Failed to rename file' });
    }
});

// Add trash endpoint
appExpress.post('/trash', (req, res) => {
    const { path: filePath } = req.body;
    if (!filePath) {
        return res.status(400).json({ success: false, error: 'Path is required' });
    }

    try {
        // Convert path to absolute path if it's a special path
        let absolutePath = filePath;
        if (filePath.startsWith('/')) {
            switch (filePath) {
                case '/Downloads':
                    absolutePath = process.env.HOME + '/Downloads';
                    break;
                case '/Desktop':
                    absolutePath = process.env.HOME + '/Desktop';
                    break;
                case '/Documents':
                    absolutePath = process.env.HOME + '/Documents';
                    break;
                case '/':
                    absolutePath = process.env.HOME;
                    break;
                default:
                    const parts = filePath.split('/').filter(Boolean);
                    if (parts[0] === 'Downloads' || parts[0] === 'Desktop' || parts[0] === 'Documents') {
                        absolutePath = process.env.HOME + filePath;
                    }
            }
        }

        // Check if file exists
        if (!fs.existsSync(absolutePath)) {
            return res.status(400).json({ success: false, error: 'File does not exist' });
        }

        // Create trash directory if it doesn't exist
        const trashDir = path.join(process.env.HOME, '.local', 'share', 'Trash', 'files');
        if (!fs.existsSync(trashDir)) {
            fs.mkdirSync(trashDir, { recursive: true });
        }

        // Generate unique name for trashed file
        const fileName = path.basename(absolutePath);
        let newPath = path.join(trashDir, fileName);
        let counter = 1;
        while (fs.existsSync(newPath)) {
            const ext = path.extname(fileName);
            const name = path.basename(fileName, ext);
            newPath = path.join(trashDir, `${name} (${counter})${ext}`);
            counter++;
        }

        // Move file to trash
        fs.renameSync(absolutePath, newPath);
        res.json({ success: true, message: 'File moved to trash successfully' });
    } catch (error) {
        console.error('Error moving to trash:', error);
        res.status(500).json({ success: false, error: 'Failed to move file to trash' });
    }
});

// Add download endpoint for Google Drive files
appExpress.get('/download', async (req, res) => {
    if (!oAuth2Client.credentials) {
        return res.status(401).json({ error: "Authorization required" });
    }

    const fileId = req.query.fileId;
    if (!fileId) {
        return res.status(400).json({ error: "File ID is required" });
    }

    try {
        const drive = google.drive({ version: 'v3', auth: oAuth2Client });

        // Get file metadata
        const file = await drive.files.get({
            fileId: fileId,
            fields: 'name, mimeType'
        });

        // Get file content
        const response = await drive.files.get({
            fileId: fileId,
            alt: 'media'
        }, { responseType: 'stream' });

        // Set response headers
        res.setHeader('Content-Type', file.data.mimeType);
        res.setHeader('Content-Disposition', `attachment; filename="${file.data.name}"`);

        // Pipe the file stream to the response
        response.data.pipe(res);
    } catch (error) {
        console.error('Error downloading file:', error);
        res.status(500).json({ error: "Failed to download file" });
    }
});

// Add delete endpoint
appExpress.delete('/delete', (req, res) => {
    const { path: filePath, isDirectory } = req.body;
    if (!filePath) {
        return res.status(400).json({ success: false, error: 'Path is required' });
    }

    try {
        // Convert path to absolute path if it's a special path
        let absolutePath = filePath;
        if (filePath.startsWith('/')) {
            switch (filePath) {
                case '/Downloads':
                    absolutePath = path.join(process.env.HOME, 'Downloads');
                    break;
                case '/Desktop':
                    absolutePath = path.join(process.env.HOME, 'Desktop');
                    break;
                case '/Documents':
                    absolutePath = path.join(process.env.HOME, 'Documents');
                    break;
                case '/':
                    absolutePath = process.env.HOME;
                    break;
                default:
                    const parts = filePath.split('/').filter(Boolean);
                    if (parts[0] === 'Downloads' || parts[0] === 'Desktop' || parts[0] === 'Documents') {
                        absolutePath = path.join(process.env.HOME, ...parts);
                    }
            }
        }

        // Normalize the path
        absolutePath = path.normalize(absolutePath);

        // Check if file/folder exists
        if (!fs.existsSync(absolutePath)) {
            return res.status(400).json({
                success: false,
                error: 'File or folder does not exist',
                path: absolutePath
            });
        }

        // Check if we have permission to delete
        try {
            fs.accessSync(absolutePath, fs.constants.W_OK);
        } catch (error) {
            return res.status(403).json({
                success: false,
                error: 'Permission denied: Cannot delete this item',
                path: absolutePath
            });
        }

        // Get file stats to verify if it's a directory
        const stats = fs.statSync(absolutePath);
        const isActuallyDirectory = stats.isDirectory();

        // Verify if the isDirectory flag matches the actual type
        if (isDirectory !== isActuallyDirectory) {
            return res.status(400).json({
                success: false,
                error: `Item is a ${isActuallyDirectory ? 'directory' : 'file'}, not a ${isDirectory ? 'directory' : 'file'}`,
                path: absolutePath
            });
        }

        // Delete file or folder
        try {
            if (isDirectory) {
                fs.rmSync(absolutePath, { recursive: true, force: true });
            } else {
                fs.unlinkSync(absolutePath);
            }
            res.json({
                success: true,
                message: 'Item deleted successfully',
                path: absolutePath
            });
        } catch (deleteError) {
            console.error('Error during deletion:', deleteError);
            return res.status(500).json({
                success: false,
                error: `Failed to delete item: ${deleteError.message}`,
                path: absolutePath
            });
        }
    } catch (error) {
        console.error('Error in delete operation:', error);
        res.status(500).json({
            success: false,
            error: `Failed to delete item: ${error.message}`,
            path: filePath
        });
    }
});

// Add endpoint to create folder in Google Drive
appExpress.post('/create-drive-folder', async (req, res) => {
    if (!oAuth2Client.credentials) {
        return res.status(401).json({ error: "Authorization required" });
    }

    const { folderName, parentId } = req.body;
    if (!folderName) {
        return res.status(400).json({ error: "Folder name is required" });
    }

    const drive = google.drive({ version: 'v3', auth: oAuth2Client });

    try {
        const fileMetadata = {
            name: folderName,
            mimeType: 'application/vnd.google-apps.folder',
            parents: [parentId || 'root']
        };

        const response = await drive.files.create({
            resource: fileMetadata,
            fields: 'id, name, webViewLink'
        });

        res.json({
            success: true,
            folderId: response.data.id,
            name: response.data.name,
            webViewLink: response.data.webViewLink
        });
    } catch (error) {
        console.error('Error creating folder:', error);
        res.status(500).json({
            success: false,
            error: error.message || "Failed to create folder"
        });
    }
});

// Add endpoint to create and sync a new folder
appExpress.post('/create-sync-folder', async (req, res) => {
    if (!oAuth2Client.credentials) {
        return res.status(401).json({ error: "Authorization required" });
    }

    const { folderName, folderLocation } = req.body;
    if (!folderName || !folderLocation) {
        return res.status(400).json({ error: "Folder name and location are required" });
    }

    try {
        // Validate folder name
        if (!/^[a-zA-Z0-9\s\-_]+$/.test(folderName)) {
            return res.status(400).json({ error: "Folder name contains invalid characters" });
        }

        // Validate folder location exists
        if (!fs.existsSync(folderLocation)) {
            return res.status(400).json({ error: "Selected location does not exist" });
        }

        // Create local folder
        const localFolderPath = path.join(folderLocation, folderName);
        console.log('Creating local folder at:', localFolderPath);

        try {
            if (fs.existsSync(localFolderPath)) {
                return res.status(400).json({ error: "A folder with this name already exists" });
            }
            fs.mkdirSync(localFolderPath, { recursive: true });
            console.log('Local folder created successfully');
        } catch (error) {
            console.error('Error creating local folder:', error);
            return res.status(500).json({ error: "Failed to create local folder: " + error.message });
        }

        // Create Google Drive folder
        console.log('Creating Drive folder:', folderName);
        const drive = google.drive({ version: 'v3', auth: oAuth2Client });
        const fileMetadata = {
            name: folderName,
            mimeType: 'application/vnd.google-apps.folder',
            parents: ['root']
        };

        try {
            const response = await drive.files.create({
                resource: fileMetadata,
                fields: 'id, name, webViewLink'
            });
            console.log('Drive folder created successfully:', response.data.id);

            // Store sync information
            const syncInfo = {
                id: response.data.id,
                name: folderName,
                localPath: localFolderPath,
                type: 'drive',
                webViewLink: response.data.webViewLink
            };

            // Start watching the folder for changes
            try {
                // Use chokidar for more reliable file watching
                const chokidar = require('chokidar');

                const watcher = chokidar.watch(localFolderPath, {
                    ignored: /(^|[\/\\])\../, // ignore dotfiles
                    persistent: true,
                    ignoreInitial: true,
                    awaitWriteFinish: {
                        stabilityThreshold: 2000,
                        pollInterval: 100
                    },
                    usePolling: true, // Enable polling for better reliability
                    interval: 1000, // Poll every second
                    depth: undefined // Watch all subdirectories
                });

                // Handle file additions and changes
                watcher.on('add', async (filePath) => {
                    console.log('File added:', filePath);
                    try {
                        // Wait a bit to ensure file is completely written
                        await new Promise(resolve => setTimeout(resolve, 1000));
                        await handleFileChange(filePath, syncInfo);
                    } catch (error) {
                        console.error('Error handling file addition:', error);
                    }
                });

                watcher.on('change', async (filePath) => {
                    console.log('File changed:', filePath);
                    try {
                        // Wait a bit to ensure file is completely written
                        await new Promise(resolve => setTimeout(resolve, 1000));
                        await handleFileChange(filePath, syncInfo);
                    } catch (error) {
                        console.error('Error handling file change:', error);
                    }
                });

                // Handle file deletions
                watcher.on('unlink', async (filePath) => {
                    console.log('File deleted:', filePath);
                    try {
                        await handleFileDeletion(filePath, syncInfo);
                    } catch (error) {
                        console.error('Error handling file deletion:', error);
                    }
                });

                // Handle directory additions
                watcher.on('addDir', async (dirPath) => {
                    console.log('Directory added:', dirPath);
                    try {
                        await handleDirectoryChange(dirPath, syncInfo);
                    } catch (error) {
                        console.error('Error handling directory addition:', error);
                    }
                });

                // Handle directory deletions
                watcher.on('unlinkDir', async (dirPath) => {
                    console.log('Directory deleted:', dirPath);
                    try {
                        await handleDirectoryDeletion(dirPath, syncInfo);
                    } catch (error) {
                        console.error('Error handling directory deletion:', error);
                    }
                });

                // Handle errors
                watcher.on('error', error => {
                    console.error('Watcher error:', error);
                });

                // Store the watcher reference and sync info
                folderWatchers.set(localFolderPath, {
                    watcher: watcher,
                    syncInfo: syncInfo
                });
                console.log('Folder watcher started successfully');

                // Helper function to handle file changes
                async function handleFileChange(filePath, syncInfo) {
                    try {
                        const filename = path.basename(filePath);
                        const stats = fs.statSync(filePath);

                        if (stats.isFile()) {
                            const drive = google.drive({ version: 'v3', auth: oAuth2Client });

                            // Check if file already exists in Drive
                            const existingFile = await drive.files.list({
                                q: `name = '${filename}' and '${syncInfo.id}' in parents and trashed = false`,
                                fields: 'files(id)'
                            });

                            const fileMetadata = {
                                name: filename,
                                parents: [syncInfo.id]
                            };

                            const media = {
                                mimeType: stats.mimeType || 'application/octet-stream',
                                body: fs.createReadStream(filePath)
                            };

                            if (existingFile.data.files.length > 0) {
                                // Update existing file
                                await drive.files.update({
                                    fileId: existingFile.data.files[0].id,
                                    media: media,
                                    fields: 'id, name, webViewLink'
                                });
                                console.log('File updated in Drive:', filename);
                            } else {
                                // Create new file
                                const uploadedFile = await drive.files.create({
                                    resource: fileMetadata,
                                    media: media,
                                    fields: 'id, name, webViewLink'
                                });
                                console.log('File uploaded to Drive:', filename);

                                // Notify the client about the new file
                                if (global.io) {
                                    global.io.emit('fileSynced', {
                                        type: 'upload',
                                        file: {
                                            id: uploadedFile.data.id,
                                            name: filename,
                                            webViewLink: uploadedFile.data.webViewLink
                                        }
                                    });
                                }
                            }
                        }
                    } catch (error) {
                        console.error('Error handling file change:', error);
                        // Retry after a delay if it's a network error
                        if (error.message.includes('network') || error.message.includes('timeout')) {
                            setTimeout(() => handleFileChange(filePath, syncInfo), 5000);
                        }
                    }
                }

                // Helper function to handle file deletions
                async function handleFileDeletion(filePath, syncInfo) {
                    try {
                        const filename = path.basename(filePath);
                        const drive = google.drive({ version: 'v3', auth: oAuth2Client });

                        // Search for the file in Drive
                        const response = await drive.files.list({
                            q: `name = '${filename}' and '${syncInfo.id}' in parents and trashed = false`,
                            fields: 'files(id)'
                        });

                        if (response.data.files.length > 0) {
                            await drive.files.delete({
                                fileId: response.data.files[0].id
                            });
                            console.log('File deleted from Drive:', filename);

                            // Notify the client about the deletion
                            if (global.io) {
                                global.io.emit('fileSynced', {
                                    type: 'delete',
                                    file: {
                                        name: filename
                                    }
                                });
                            }
                        }
                    } catch (error) {
                        console.error('Error handling file deletion:', error);
                        // Retry after a delay if it's a network error
                        if (error.message.includes('network') || error.message.includes('timeout')) {
                            setTimeout(() => handleFileDeletion(filePath, syncInfo), 5000);
                        }
                    }
                }

                // Helper function to handle directory changes
                async function handleDirectoryChange(dirPath, syncInfo) {
                    try {
                        const dirname = path.basename(dirPath);
                        const drive = google.drive({ version: 'v3', auth: oAuth2Client });

                        // Check if directory already exists in Drive
                        const existingDir = await drive.files.list({
                            q: `name = '${dirname}' and mimeType = 'application/vnd.google-apps.folder' and '${syncInfo.id}' in parents and trashed = false`,
                            fields: 'files(id)'
                        });

                        if (existingDir.data.files.length === 0) {
                            const fileMetadata = {
                                name: dirname,
                                mimeType: 'application/vnd.google-apps.folder',
                                parents: [syncInfo.id]
                            };

                            const uploadedDir = await drive.files.create({
                                resource: fileMetadata,
                                fields: 'id, name, webViewLink'
                            });
                            console.log('Directory created in Drive:', dirname);

                            // Notify the client about the new directory
                            if (global.io) {
                                global.io.emit('fileSynced', {
                                    type: 'upload',
                                    file: {
                                        id: uploadedDir.data.id,
                                        name: dirname,
                                        webViewLink: uploadedDir.data.webViewLink,
                                        isFolder: true
                                    }
                                });
                            }
                        }
                    } catch (error) {
                        console.error('Error handling directory change:', error);
                        // Retry after a delay if it's a network error
                        if (error.message.includes('network') || error.message.includes('timeout')) {
                            setTimeout(() => handleDirectoryChange(dirPath, syncInfo), 5000);
                        }
                    }
                }

                // Helper function to handle directory deletions
                async function handleDirectoryDeletion(dirPath, syncInfo) {
                    try {
                        const dirname = path.basename(dirPath);
                        const drive = google.drive({ version: 'v3', auth: oAuth2Client });

                        // Search for the directory in Drive
                        const response = await drive.files.list({
                            q: `name = '${dirname}' and mimeType = 'application/vnd.google-apps.folder' and '${syncInfo.id}' in parents and trashed = false`,
                            fields: 'files(id)'
                        });

                        if (response.data.files.length > 0) {
                            await drive.files.delete({
                                fileId: response.data.files[0].id
                            });
                            console.log('Directory deleted from Drive:', dirname);

                            // Notify the client about the deletion
                            if (global.io) {
                                global.io.emit('fileSynced', {
                                    type: 'delete',
                                    file: {
                                        name: dirname,
                                        isFolder: true
                                    }
                                });
                            }
                        }
                    } catch (error) {
                        console.error('Error handling directory deletion:', error);
                        // Retry after a delay if it's a network error
                        if (error.message.includes('network') || error.message.includes('timeout')) {
                            setTimeout(() => handleDirectoryDeletion(dirPath, syncInfo), 5000);
                        }
                    }
                }

                res.json({
                    success: true,
                    syncInfo: syncInfo
                });
            } catch (watchError) {
                console.error('Error setting up folder watcher:', watchError);
                // Still return success since the folders were created
                res.json({
                    success: true,
                    syncInfo: syncInfo,
                    warning: "Folder created but file watching failed"
                });
            }
        } catch (driveError) {
            console.error('Error creating Drive folder:', driveError);
            // Clean up local folder since Drive creation failed
            try {
                fs.rmdirSync(localFolderPath, { recursive: true });
            } catch (cleanupError) {
                console.error('Error cleaning up local folder:', cleanupError);
            }
            return res.status(500).json({
                success: false,
                error: "Failed to create Drive folder: " + driveError.message
            });
        }
    } catch (error) {
        console.error('Error in create-sync-folder:', error);
        res.status(500).json({
            success: false,
            error: error.message || "Failed to create sync folder"
        });
    }
});

// Add trash-files endpoint
appExpress.get('/trash-files', async (req, res) => {
    if (!oAuth2Client.credentials) {
        return res.status(401).json({ error: "Authorization required. Please Authorize the app first." });
    }

    const drive = google.drive({ version: 'v3', auth: oAuth2Client });

    try {
        const response = await drive.files.list({
            q: 'trashed = true',
            pageSize: 100,
            fields: 'files(id, name, mimeType, size, webViewLink, trashedTime, iconLink)',
            orderBy: 'trashedTime desc',
            spaces: 'drive'
        });

        // Transform the response to include isFolder flag and format size
        const files = response.data.files.map(file => ({
            ...file,
            isFolder: file.mimeType === 'application/vnd.google-apps.folder',
            size: file.size ? formatBytes(file.size) : '0 Bytes'
        }));

        res.json(files);
    } catch (error) {
        console.error('Error fetching trash files:', error);
        if (error.code === 401) {
            res.status(401).json({ error: "Authorization required. Please log in again." });
        } else if (error.code === 403) {
            res.status(403).json({ error: "Permission denied. Please check your Google Drive permissions." });
        } else {
            res.status(500).json({ error: "Failed to fetch trash files. Please try again." });
        }
    }
});

// Add restore-from-trash endpoint
appExpress.post('/restore-from-trash', async (req, res) => {
    if (!oAuth2Client.credentials) {
        return res.status(401).json({ error: "Authorization required. Please Authorize the app first." });
    }

    const fileId = req.query.fileId;
    if (!fileId) {
        return res.status(400).json({ error: "File ID is required" });
    }

    const drive = google.drive({ version: 'v3', auth: oAuth2Client });

    try {
        await drive.files.update({
            fileId: fileId,
            removeParents: 'trash',
            addParents: 'root'
        });

        res.json({ success: true, message: "File restored successfully" });
    } catch (error) {
        console.error('Error restoring file:', error);
        res.status(500).json({ error: "Failed to restore file" });
    }
});

// Add delete-permanently endpoint
appExpress.post('/delete-permanently', async (req, res) => {
    if (!oAuth2Client.credentials) {
        return res.status(401).json({ error: "Authorization required. Please Authorize the app first." });
    }

    const fileId = req.query.fileId;
    if (!fileId) {
        return res.status(400).json({ error: "File ID is required" });
    }

    const drive = google.drive({ version: 'v3', auth: oAuth2Client });

    try {
        await drive.files.delete({
            fileId: fileId
        });

        res.json({ success: true, message: "File permanently deleted" });
    } catch (error) {
        console.error('Error deleting file permanently:', error);
        res.status(500).json({ error: "Failed to delete file permanently" });
    }
});

// Add endpoint to handle folder selection
appExpress.get('/select-folder', async (req, res) => {
    try {
        const result = await dialog.showOpenDialog({
            properties: ['openDirectory']
        });

        if (result.canceled) {
            return res.json({ path: null });
        }

        res.json({ path: result.filePaths[0] });
    } catch (error) {
        console.error('Error selecting folder:', error);
        res.status(500).json({ error: 'Failed to select folder' });
    }
});

// Add new endpoint to verify folder accessibility
appExpress.get('/verify-folder', (req, res) => {
    try {
        const { path } = req.query;
        if (!path) {
            return res.status(400).json({
                success: false,
                error: "Missing folder path"
            });
        }

        // Check if path exists and is accessible
        if (!fs.existsSync(path)) {
            return res.status(404).json({
                success: false,
                error: "Folder does not exist"
            });
        }

        // Check if path is a directory
        const stats = fs.statSync(path);
        if (!stats.isDirectory()) {
            return res.status(400).json({
                success: false,
                error: "Path is not a directory"
            });
        }

        // Check if we have read permissions
        try {
            fs.accessSync(path, fs.constants.R_OK);
        } catch (error) {
            return res.status(403).json({
                success: false,
                error: "No read permission for folder"
            });
        }

        res.json({
            success: true,
            message: "Folder is accessible"
        });
    } catch (error) {
        console.error('Error verifying folder:', error);
        res.status(500).json({
            success: false,
            error: "Failed to verify folder: " + error.message
        });
    }
});

// Update the setup-sync-watcher endpoint
appExpress.post('/setup-sync-watcher', async (req, res) => {
    try {
        const { localPath, syncInfo } = req.body;

        if (!localPath || !syncInfo) {
            return res.status(400).json({
                success: false,
                error: "Missing required parameters"
            });
        }

        // Verify folder exists and is accessible
        if (!fs.existsSync(localPath)) {
            return res.status(404).json({
                success: false,
                error: "Folder does not exist"
            });
        }

        const stats = fs.statSync(localPath);
        if (!stats.isDirectory()) {
            return res.status(400).json({
                success: false,
                error: "Path is not a directory"
            });
        }

        // Check if we have read permissions
        try {
            fs.accessSync(localPath, fs.constants.R_OK);
        } catch (error) {
            return res.status(403).json({
                success: false,
                error: "No read permission for folder"
            });
        }

        // Use chokidar for more reliable file watching
        const chokidar = require('chokidar');

        // If there's an existing watcher, close it first
        const existingWatcher = folderWatchers.get(localPath);
        if (existingWatcher && existingWatcher.watcher) {
            await existingWatcher.watcher.close();
        }

        const watcher = chokidar.watch(localPath, {
            ignored: /(^|[\/\\])\../, // ignore dotfiles
            persistent: true,
            ignoreInitial: true,
            awaitWriteFinish: {
                stabilityThreshold: 2000,
                pollInterval: 100
            },
            usePolling: true, // Enable polling for better reliability
            interval: 1000, // Poll every second
            depth: undefined // Watch all subdirectories
        });

        // Handle file additions and changes
        watcher.on('add', async (filePath) => {
            console.log('File added:', filePath);
            try {
                // Wait a bit to ensure file is completely written
                await new Promise(resolve => setTimeout(resolve, 1000));
                await handleFileChange(filePath, syncInfo);
            } catch (error) {
                console.error('Error handling file addition:', error);
            }
        });

        watcher.on('change', async (filePath) => {
            console.log('File changed:', filePath);
            try {
                // Wait a bit to ensure file is completely written
                await new Promise(resolve => setTimeout(resolve, 1000));
                await handleFileChange(filePath, syncInfo);
            } catch (error) {
                console.error('Error handling file change:', error);
            }
        });

        // Handle file deletions
        watcher.on('unlink', async (filePath) => {
            console.log('File deleted:', filePath);
            try {
                await handleFileDeletion(filePath, syncInfo);
            } catch (error) {
                console.error('Error handling file deletion:', error);
            }
        });

        // Handle directory additions
        watcher.on('addDir', async (dirPath) => {
            console.log('Directory added:', dirPath);
            try {
                await handleDirectoryChange(dirPath, syncInfo);
            } catch (error) {
                console.error('Error handling directory addition:', error);
            }
        });

        // Handle directory deletions
        watcher.on('unlinkDir', async (dirPath) => {
            console.log('Directory deleted:', dirPath);
            try {
                await handleDirectoryDeletion(dirPath, syncInfo);
            } catch (error) {
                console.error('Error handling directory deletion:', error);
            }
        });

        // Handle errors
        watcher.on('error', error => {
            console.error('Watcher error:', error);
        });

        // Store the watcher reference and sync info
        folderWatchers.set(localPath, {
            watcher: watcher,
            syncInfo: syncInfo
        });
        console.log('Folder watcher started successfully for:', localPath);

        res.json({
            success: true,
            message: "Folder watcher set up successfully"
        });
    } catch (error) {
        console.error('Error setting up folder watcher:', error);
        res.status(500).json({
            success: false,
            error: "Failed to set up folder watcher: " + error.message
        });
    }
});

// Add function to sync existing files
async function syncExistingFiles(localPath, syncInfo) {
    try {
        const files = fs.readdirSync(localPath);
        const drive = google.drive({ version: 'v3', auth: oAuth2Client });

        for (const file of files) {
            const filePath = path.join(localPath, file);
            const stats = fs.statSync(filePath);

            if (stats.isDirectory()) {
                // Create folder in Drive
                const fileMetadata = {
                    name: file,
                    mimeType: 'application/vnd.google-apps.folder',
                    parents: [syncInfo.id]
                };

                const folder = await drive.files.create({
                    resource: fileMetadata,
                    fields: 'id, name, webViewLink'
                });

                // Recursively sync contents of subfolder
                await syncExistingFiles(filePath, {
                    ...syncInfo,
                    id: folder.data.id
                });
            } else {
                // Upload file to Drive
                const fileMetadata = {
                    name: file,
                    parents: [syncInfo.id]
                };

                const media = {
                    mimeType: stats.mimeType || 'application/octet-stream',
                    body: fs.createReadStream(filePath)
                };

                await drive.files.create({
                    resource: fileMetadata,
                    media: media,
                    fields: 'id, name, webViewLink'
                });
            }
        }
    } catch (error) {
        console.error('Error syncing existing files:', error);
        throw error;
    }
}

// Update the sync-local-folder endpoint
appExpress.post('/sync-local-folder', async (req, res) => {
    if (!oAuth2Client.credentials) {
        return res.status(401).json({ error: "Authorization required" });
    }

    const { localPath } = req.body;
    if (!localPath) {
        return res.status(400).json({ error: "Local folder path is required" });
    }

    try {
        // Validate local path exists
        if (!fs.existsSync(localPath)) {
            return res.status(400).json({ error: "Selected folder does not exist" });
        }

        // Get folder name from path
        const folderName = path.basename(localPath);

        // Create Google Drive folder
        console.log('Creating Drive folder:', folderName);
        const drive = google.drive({ version: 'v3', auth: oAuth2Client });
        const fileMetadata = {
            name: folderName,
            mimeType: 'application/vnd.google-apps.folder',
            parents: ['root']
        };

        try {
            const response = await drive.files.create({
                resource: fileMetadata,
                fields: 'id, name, webViewLink'
            });
            console.log('Drive folder created successfully:', response.data.id);

            // Store sync information
            const syncInfo = {
                id: response.data.id,
                name: folderName,
                localPath: localPath,
                type: 'local',
                webViewLink: response.data.webViewLink
            };

            // Sync existing files
            console.log('Syncing existing files...');
            await syncExistingFiles(localPath, syncInfo);
            console.log('Existing files synced successfully');

            // Start watching the folder for changes
            try {
                // Use chokidar for more reliable file watching
                const chokidar = require('chokidar');

                const watcher = chokidar.watch(localPath, {
                    ignored: /(^|[\/\\])\../, // ignore dotfiles
                    persistent: true,
                    ignoreInitial: true,
                    awaitWriteFinish: {
                        stabilityThreshold: 2000,
                        pollInterval: 100
                    },
                    usePolling: true, // Enable polling for better reliability
                    interval: 1000, // Poll every second
                    depth: undefined // Watch all subdirectories
                });

                // Handle file additions and changes
                watcher.on('add', async (filePath) => {
                    console.log('File added:', filePath);
                    try {
                        // Wait a bit to ensure file is completely written
                        await new Promise(resolve => setTimeout(resolve, 1000));
                        await handleFileChange(filePath, syncInfo);
                    } catch (error) {
                        console.error('Error handling file addition:', error);
                    }
                });

                watcher.on('change', async (filePath) => {
                    console.log('File changed:', filePath);
                    try {
                        // Wait a bit to ensure file is completely written
                        await new Promise(resolve => setTimeout(resolve, 1000));
                        await handleFileChange(filePath, syncInfo);
                    } catch (error) {
                        console.error('Error handling file change:', error);
                    }
                });

                // Handle file deletions
                watcher.on('unlink', async (filePath) => {
                    console.log('File deleted:', filePath);
                    try {
                        await handleFileDeletion(filePath, syncInfo);
                    } catch (error) {
                        console.error('Error handling file deletion:', error);
                    }
                });

                // Handle directory additions
                watcher.on('addDir', async (dirPath) => {
                    console.log('Directory added:', dirPath);
                    try {
                        await handleDirectoryChange(dirPath, syncInfo);
                    } catch (error) {
                        console.error('Error handling directory addition:', error);
                    }
                });

                // Handle directory deletions
                watcher.on('unlinkDir', async (dirPath) => {
                    console.log('Directory deleted:', dirPath);
                    try {
                        await handleDirectoryDeletion(dirPath, syncInfo);
                    } catch (error) {
                        console.error('Error handling directory deletion:', error);
                    }
                });

                // Handle errors
                watcher.on('error', error => {
                    console.error('Watcher error:', error);
                });

                // Store the watcher reference and sync info
                folderWatchers.set(localPath, {
                    watcher: watcher,
                    syncInfo: syncInfo
                });
                console.log('Folder watcher started successfully');

                res.json({
                    success: true,
                    syncInfo: syncInfo
                });
            } catch (watchError) {
                console.error('Error setting up folder watcher:', watchError);
                // Still return success since the folders were created and files were synced
                res.json({
                    success: true,
                    syncInfo: syncInfo,
                    warning: "Folder synced but file watching failed"
                });
            }
        } catch (driveError) {
            console.error('Error creating Drive folder:', driveError);
            return res.status(500).json({
                success: false,
                error: "Failed to create Drive folder: " + driveError.message
            });
        }
    } catch (error) {
        console.error('Error in sync-local-folder:', error);
        res.status(500).json({
            success: false,
            error: error.message || "Failed to sync local folder"
        });
    }
});

// Add storage-info endpoint
appExpress.get('/storage-info', async (req, res) => {
    if (!oAuth2Client.credentials) {
        return res.status(401).json({ error: "Authorization required. Please Authorize the app first." });
    }

    const drive = google.drive({ version: 'v3', auth: oAuth2Client });

    try {
        const response = await drive.about.get({
            fields: 'storageQuota'
        });

        const storageQuota = response.data.storageQuota;
        const usedSpace = parseInt(storageQuota.usage || '0');
        const totalSpace = parseInt(storageQuota.limit || '0');

        res.json({
            usedSpace,
            totalSpace,
            remainingSpace: totalSpace - usedSpace
        });
    } catch (error) {
        console.error('Error fetching storage info:', error);
        if (error.code === 401) {
            res.status(401).json({ error: "Authorization required. Please log in again." });
        } else if (error.code === 403) {
            res.status(403).json({ error: "Permission denied. Please check your Google Drive permissions." });
        } else {
            res.status(500).json({ error: "Failed to fetch storage info. Please try again." });
        }
    }
});

// Recursively list all files in a folder (for upload after sync)
appExpress.get('/list-local-files', (req, res) => {
    const folderPath = req.query.path;
    if (!folderPath) {
        return res.status(400).json({ success: false, error: 'Missing folder path' });
    }
    function walk(dir, base) {
        let results = [];
        const list = fs.readdirSync(dir);
        list.forEach(file => {
            const filePath = require('path').join(dir, file);
            const stat = fs.statSync(filePath);
            if (stat && stat.isDirectory()) {
                results = results.concat(walk(filePath, base));
            } else {
                results.push({
                    path: filePath,
                    name: file,
                    relativePath: require('path').relative(base, filePath).replace(/\\/g, '/')
                });
            }
        });
        return results;
    }
    try {
        const files = walk(folderPath, folderPath);
        res.json({ success: true, files });
    } catch (error) {
        console.error('Error listing local files:', error);
        res.status(500).json({ success: false, error: 'Failed to list local files' });
    }
});

// Stream a local file as a blob (for upload)
appExpress.get('/read-local-file', (req, res) => {
    const filePath = req.query.path;
    if (!filePath) {
        return res.status(400).json({ success: false, error: 'Missing file path' });
    }
    try {
        if (!fs.existsSync(filePath)) {
            return res.status(404).json({ success: false, error: 'File does not exist' });
        }
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) {
            return res.status(400).json({ success: false, error: 'Path is not a file' });
        }
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${require('path').basename(filePath)}"`);
        const stream = fs.createReadStream(filePath);
        stream.pipe(res);
    } catch (error) {
        console.error('Error reading local file:', error);
        res.status(500).json({ success: false, error: 'Failed to read local file' });
    }
});

app.on('ready', createWindow)

ipcMain.on('authorize', () => {
    authorize();
})

appExpress.listen(3000, () => {
    console.log("App is listening on port 3000")
})